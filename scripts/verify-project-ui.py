import runpy
from pathlib import Path
from playwright.sync_api import expect

ui = runpy.run_path(str(Path(__file__).with_name("verify-provider-ui.py")))
mock = ui["MOCK"].replace("const f = window.fixture;", """
    const f = window.fixture;
    if (cmd === 'projects') return Array.from({length:21}, (_,i)=>({
      id:String(i), name:'媒体'+i, input:{durationMs:2000,audioTracks:[]}
    }));
    if (cmd === 'delete_project') return;
""")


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
            click("项目管理")
            rows = page.locator(".project-row")
            expect(rows).to_have_count(10)
            click("下一页")
            click("下一页")
            expect(rows).to_have_count(1)
            click("打开")
            expect(page.get_by_label("项目", exact=True)).to_have_value("20")
            click("项目管理")
            click("删除")
            click("取消")
            expect(rows).to_have_count(1)
            for i in range(21):
                click("删除")
                click("确定删除")
                if i == 0:
                    expect(rows).to_have_count(10)
                    expect(page.get_by_label("项目", exact=True)).to_have_value("0")
            expect(page.get_by_text("暂无项目", exact=True)).to_be_visible()
            click("关闭")
            expect(page.get_by_label("项目", exact=True)).to_have_value("")
            browser.close()
            print("PASS project management")
    finally:
        server.shutdown()


if __name__ == "__main__":
    verify()
