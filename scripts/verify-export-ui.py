import runpy
from pathlib import Path
from playwright.sync_api import expect

ui = runpy.run_path(str(Path(__file__).with_name("verify-provider-ui.py")))
mock = ui["MOCK"].replace("async (cmd)", "async (cmd, args)").replace("const f = window.fixture;", """
    const f = window.fixture;
    if (cmd === 'preview_export') return args.format;
    if (cmd === 'plugin:dialog|open') { f.opens++; return f.folder; }
    if (cmd === 'export_batch') {
      f.request = args;
      return args.formats.map(fmt => f.folder + '/Fixture.' + fmt);
    }
""") + """
const entries = [{id:'one',startMs:0,endMs:1000,text:'第一段',sourceIds:['one']}];
fixture.documents = {revision:'original',original:'original',entries,segments:entries,reviewGroups:[],waveformPeaks:[]};
fixture.opens = 0;
fixture.folder = '/out';
"""

def verify():
    server = ui["http"].server.ThreadingHTTPServer(("127.0.0.1", 0), ui["functools"].partial(
        ui["QuietHandler"], directory=str(ui["ROOT"] / "ui/dist")))
    ui["threading"].Thread(target=server.serve_forever, daemon=True).start()
    try:
        with ui["sync_playwright"]() as p:
            browser = p.chromium.launch(channel="msedge")
            page = browser.new_page()
            page.set_default_timeout(3000)
            page.add_init_script(mock)
            page.goto(f"http://127.0.0.1:{server.server_port}")
            def click(name):
                page.get_by_role("button", name=name, exact=True).first.click()
            click("导出交付")
            click("SRT")
            expect(page.get_by_role("button", name="保存到文件")).to_be_disabled()
            for fmt in ["SRT", "VTT", "TXT", "JSON"]:
                click(fmt)
            expect(page.locator("pre")).to_have_text("json")
            click("保存 4 份文件")
            expect(page.get_by_text("已导出 4 份文件", exact=False)).to_be_visible()
            assert page.evaluate("fixture.opens") == 1
            assert page.evaluate("fixture.request.formats") == ["srt", "vtt", "txt", "json"]
            page.evaluate("fixture.folder = null; fixture.request = null")
            click("保存 4 份文件")
            expect(page.get_by_role("button", name="保存 4 份文件")).to_be_enabled()
            assert page.evaluate("fixture.opens === 2 && fixture.request === null")
            page.locator("select:has(option[value=candidate])").select_option("candidate")
            click("MD")
            expect(page.get_by_role("button", name="保存 2 份文件")).to_be_disabled()
            expect(page.get_by_role("button", name="SRT")).to_have_count(0)
            browser.close()
            print("PASS multi-format export")
    finally:
        server.shutdown()


if __name__ == "__main__":
    verify()
