"""Verify both text operations freeze the shared model and thinking controls."""
import functools
import http.server
from pathlib import Path
import runpy
import threading
from playwright.sync_api import sync_playwright, expect

ui = runpy.run_path(str(Path(__file__).with_name("verify-provider-ui.py")))
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(
    ui["QuietHandler"], directory=str(ui["ROOT"] / "ui/dist")))
threading.Thread(target=server.serve_forever, daemon=True).start()
try:
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge")
        page=browser.new_page()
        page.set_default_timeout(3000)
        errors=[]
        page.on("pageerror",lambda e: errors.append(str(e)))
        page.add_init_script(ui["MOCK"] + """
            const entries=[{id:'one',startMs:0,endMs:1000,text:'第一段',sourceIds:['one']}];
            fixture.documents={revision:'original',original:'original',entries,segments:entries,reviewGroups:[],waveformPeaks:[]};
            const api=window.__TAURI_INTERNALS__, original=api.invoke;
            api.invoke=async(cmd,args)=>{
              if (cmd==='submit_subtitle_correct'||cmd==='submit_organize') {fixture[cmd]=args;throw 'fixture';}
              const result=await original(cmd,args);
              if(cmd==="projects") Object.assign(result[0],{serviceId:"test",providerId:"bigbear"});
              if(cmd==='connect') return {...result,operations:['subtitleCorrect','organize'],textModels:[
                {profileId:'test',model:'one',label:'模型一',profileName:'测试厂商',thinking:{supported:false}},
                {profileId:'test',model:'two',label:'模型二',profileName:'测试厂商',thinking:{supported:true,defaultEnabled:false,effort:{levels:['low','high']}}}
              ]};
              return result;
            };
        """)
        page.goto(f"http://127.0.0.1:{server.server_port}")
        click=lambda name:page.get_by_role("button",name=name,exact=True).first.click()
        expect(page.locator(".provider-anchor > button")).to_have_text("比格熊 · 已连接")
        click("字幕校对")
        click("一键自动校订")
        page.get_by_label("文本模型",exact=True).first.click()
        click("模型二 · 思考")
        page.get_by_text("高",exact=True).last.click()
        page.get_by_text("模型二",exact=True).first.click()
        click("开始校订")
        page.wait_for_function("!!fixture.submit_subtitle_correct")
        choice=page.evaluate("fixture.submit_subtitle_correct.textModel")
        assert choice==dict(bindingId="test",modelId="two",enabled=True,effort="high"),choice
        click("整理成稿")
        click("生成候选稿")
        page.wait_for_function("!!fixture.submit_organize")
        assert page.evaluate("fixture.submit_organize.textModel")==choice
        assert not errors,errors
        print("PASS",choice)
        browser.close()
finally:
    server.shutdown()
