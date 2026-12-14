"""Exercise built subtitle controls with real silent media and simulated project IPC."""
import base64
import functools
import http.server
from pathlib import Path
import runpy
import subprocess
import tempfile
import threading
from playwright.sync_api import sync_playwright, expect

ui = runpy.run_path(str(Path(__file__).with_name("verify-provider-ui.py")))
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(
    ui["QuietHandler"], directory=str(ui["ROOT"] / "ui/dist")))
threading.Thread(target=server.serve_forever, daemon=True).start()
try:
    with sync_playwright() as p, tempfile.TemporaryDirectory() as d:
        browser = p.chromium.launch(channel="msedge")
        for ext in ["wav", "mp4", "flac"]:
            path = Path(d) / ("test." + ext)
            source = "anullsrc=r=8000:cl=mono" if ext != "mp4" else "color=c=navy:s=320x180"
            seconds = 4735 if ext == "flac" else 8
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", source, "-t", str(seconds), str(path)], check=True)
            data = base64.b64encode(path.read_bytes()).decode()
            mime = "audio/" + ext if ext != "mp4" else "video/mp4"
            page = browser.new_page(viewport={"width":1475, "height":950})
            page.set_default_timeout(4000)
            page.add_init_script(ui["MOCK"].replace("durationMs:2000", f"durationMs:{seconds*1000}") + """
              const entries = ['第一段','第二段'].map((text,i)=>({id:String(i),sourceIds:[String(i)],text,startMs:4000*i,endMs:4000*(i+1)}));
              fixture.documents = {revision:'original',original:'original',entries,segments:entries,reviewGroups:[],
                waveformPeaks:Array.from({length:200},(_,i)=>.25+.7*Math.abs(Math.sin(i*2.31)))};
              const api=window.__TAURI_INTERNALS__, invoke=api.invoke;
            """ + f"""
              api.invoke=(cmd,...args)=>cmd==='playback_path'?Promise.resolve('test.{ext}'):cmd==='waveform_window'?Promise.resolve({{startMs:0,endMs:8000,mins:[],maxs:[],loaded:false,reason:'测试样例'}}):invoke(cmd,...args);
              api.convertFileSrc=()=> 'data:{mime};base64,{data}';
            """)
            page.goto(f"http://127.0.0.1:{server.server_port}")
            page.get_by_role("navigation").get_by_text("字幕校对").click()
            media = page.locator("audio,video")
            page.wait_for_function("document.querySelector('audio, video')?.readyState >= 1")
            assert not media.evaluate("m=>m.controls")
            button = lambda name: page.get_by_role("button", name=name, exact=True)
            button("播放").click()
            page.wait_for_function("document.querySelector('audio, video').currentTime > .1")
            button("暂停").click()
            button("静音").click()
            button("取消静音").click()
            button("播放速度 1 倍").click()
            assert media.evaluate("m=>m.playbackRate") == 1.25
            wave = page.locator(".timeline-ruler")
            box = wave.bounding_box()
            assert box["y"] + box["height"] <= button("播放").bounding_box()["y"]
            assert page.locator(".subtitle-rows").evaluate("el=>getComputedStyle(el,'::-webkit-scrollbar').width") == "5px"
            counter=page.locator(".subtitle-editor-shell button").last
            assert counter.evaluate("el=>getComputedStyle(el).fontSize") == "13px"
            assert counter.bounding_box()["height"] == 16
            # Verify non-editing chrome has user-select: none while editable textarea allows text selection
            assert page.locator(".shell").evaluate("el=>getComputedStyle(el).userSelect") == "none"
            assert page.get_by_label("当前字幕").evaluate("el=>getComputedStyle(el).userSelect") == "text"
            # Switch to full-duration view to test exact timeline click/drag seeking
            button("全片").click()
            for ratio, y in [(.15, 10), (.72, box["height"]-6)]:
                wave.click(position={"x":ratio*box["width"], "y":y})
                assert abs(media.evaluate("m=>m.currentTime") - seconds*ratio) < max(.12, seconds/box["width"]*3)
            page.mouse.move(box["x"]+20, box["y"]+20)
            page.mouse.down()
            page.mouse.move(box["x"]+box["width"]*.6, box["y"]+25, steps=4)
            page.mouse.up()
            assert abs(media.evaluate("m=>m.currentTime") / seconds - .6) < .02
            # Verify wheel zoom reduces visible span
            before_scale = page.locator(".timeline-scale").text_content()
            page.mouse.move(box["x"]+box["width"]*.5, box["y"]+20)
            page.mouse.wheel(0, -120)
            page.wait_for_timeout(60)
            after_scale = page.locator(".timeline-scale").text_content()
            assert before_scale != after_scale, (before_scale, after_scale)
            if ext == "mp4":
                button("全屏").click()
                page.wait_for_function("!!document.fullscreenElement")
                button("全屏").click()
                page.wait_for_function("!document.fullscreenElement")
            for width in [1475, 1280, 850, 360]:
                page.set_viewport_size({"width":width,"height":950})
                if width == 360:
                    page.locator(".subtitle-tabs button").first.click()
                pane = page.locator(".subtitle-list-pane")
                assert pane.evaluate("p=>p.scrollWidth <= p.clientWidth+1"), (ext,width)
                if ext == "flac":
                    clip = pane.bounding_box()
                    clip["height"] = 340
                    page.screenshot(clip=clip, path=str(Path(tempfile.gettempdir()) / f"review-{width}.png"))
            page.close()
            print("PASS", ext)
        browser.close()
finally:
    server.shutdown()
