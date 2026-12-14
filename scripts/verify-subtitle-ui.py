"""Exercise production React components with generated subtitles on a local Vite server."""
from playwright.sync_api import sync_playwright
from pathlib import Path
import tempfile
import subprocess, socket, time, urllib.request

with socket.socket() as port:
    port.bind(('127.0.0.1',0))
    number = port.getsockname()[1]
base = f'http://127.0.0.1:{number}'
server = subprocess.Popen(['node','node_modules/vite/bin/vite.js','ui','--host','127.0.0.1','--port',str(number),'--strictPort'])
try:
    for _ in range(100):
        try:
            urllib.request.urlopen(base).close()
            break
        except OSError:
            time.sleep(.1)
    with tempfile.NamedTemporaryFile('w',dir='ui',suffix='.tsx',encoding='utf-8',delete=False) as out:
        fixture=Path(out.name)
        out.write("""
import '/src/style.css'
import '/src/bigbear-theme.css'
import '@bgxiong/standalone-chrome/style.css'
import {SubtitleReviewWorkspace as Review} from '/src/subtitles/SubtitleReviewWorkspace.tsx'
import {autoCorrect} from '/src/subtitles/autoCorrection.ts'
import React from 'react'
const {createElement:el,useState}=React
import {createRoot} from 'react-dom/client'
const entries=Array.from({length:80},(_,i)=>({id:String(i),sourceIds:[String(i)],text:'我们第一次来到这座渔港的时候，天还没有亮。沿着防波堤往前走，远处的海面上已经有几艘满载鱼虾的小船陆续回来了。',startMs:10000*i,endMs:10000*i+9000}))
const doc={entries,reviewGroups:[],revision:'one',original:'one',schemaVersion:2}
window.checkWorker=()=>new Promise((resolve,reject)=>{
 const worker=new Worker(new URL('./src/subtitles/correct.worker.ts',import.meta.url),{type:'module'})
 worker.onerror=reject
 worker.onmessage=({data})=>{worker.terminate();resolve(data.retained)}
 worker.postMessage({draft:doc,order:new Map(),units:[],full:true})
})
window.checkLogic=()=>{
 const one={...doc,entries:[entries[0]]}
 const parts=entries[0].text.split('。').slice(0,2)
 const times=parts.map((text,i)=>({text,startMs:4500*i,endMs:4500*(i+1)}))
 const run=(units,full)=>autoCorrect(one,new Map(),units,full)
 const bad=times.map(u=>({...u,text:'x'}))
 const result=run(times,true)
 return [result.aligned,result.result.entries[1].startMs,run([],false).result.reviewGroups.length,
 run([],true).result.entries.length,run(bad,true).retained,run(times.reverse(),true).retained]
}
function App(){
 const [draft,change]=useState(doc)
 return el(Review,{draft,change,doc,rawDoc:doc,dirty:draft!==doc,activeId:'0',select(){},stop(){},bindings:{},
   positionMs:0,revisions:[{id:'one',kind:'original'},{id:'two',kind:'correction'}]})
}
document.getElementById('root').style='display:flex;height:100vh'
createRoot(document.getElementById('root')).render(el(App))
""")
    with sync_playwright() as p:
        browser=p.chromium.launch(channel='msedge')
        for w,h in [(1366,768),(1024,600),(640,620)]:
            t=browser.new_page(viewport=dict(width=w,height=h),reduced_motion='reduce')
            t.set_default_timeout(5000)
            errors=[]
            t.on('pageerror',lambda e: errors.append(str(e)))
            t.route('**/src/main.tsx',lambda r:r.fulfill(content_type='text/javascript',body=f"import '/{fixture.name}'"))

            t.goto(base)
            def button(name):return t.get_by_role('button',name=name,exact=True)
            try:
                if w<850:
                    button('字幕列表').click()
                    t.locator('[data-subtitle-row]').first.get_by_role('button').click()
                button('预览自动分段').wait_for()
                heading=t.locator('.subtitle-heading')
                assert heading.locator('h2,label').count()==0
                version=heading.get_by_role('combobox',name='文稿版本').bounding_box()
                status=heading.get_by_role('status').bounding_box()
                assert version['height']==status['height']==28 and version['y']==status['y']
                assert t.evaluate('checkWorker()')==80
                button('一键自动校订').click()
                button('全自动校订 · 无法对齐时保留原分段').click()
                button('取消').click()
                assert t.locator('.ui-chrome-textarea__font-size button').first.bounding_box()['height']==16
                assert t.evaluate('checkLogic()')==[1,4500,1,1,1,1]
                print(w,t.locator('.subtitle-heading,.subtitle-tools,.ui-chrome-textarea__font-size button,.subtitle-footer').evaluate_all('els=>els.map(e=>[e.className.slice(0,22),e.offsetHeight,e.getBoundingClientRect().top])'))
                button('预览自动分段').click()
                dialog=t.locator('.subtitle-dialog')
                bounds=dialog.bounding_box()
                assert abs(bounds['width']-w*.8)<2 and abs(bounds['height']-h*.8)<2
                footer=dialog.locator('.subtitle-footer')
                initial=footer.bounding_box()
                dialog.locator('.subtitle-body').evaluate('e=>e.scrollTop=999999')
                assert footer.bounding_box()==initial
                for selector in ['.subtitle-title']+['[data-dir='+d+']' for d in ('n','w','e','s','nw','ne','sw','se')]:
                    b=dialog.locator(selector).bounding_box()
                    before=dialog.bounding_box()
                    x,y=b['x']+b['width']/2,b['y']+b['height']/2
                    t.mouse.move(x,y);t.mouse.down();t.mouse.move(x+(-5 if 'dir=w' in selector else 5),y+(-5 if 'dir=n' in selector else 5));t.mouse.up()
                    t.wait_for_timeout(45)
                    assert dialog.bounding_box()!=before,selector
                t.mouse.click(2,2)
                dialog.wait_for(state='hidden')
                button('预览自动分段').click()
                t.keyboard.press('Escape')
                dialog.wait_for(state='hidden')
                button('预览自动分段').click()
                button('应用分段').click()
                button('复核时间（80 组）').click()
                button('认可并下一组').click()
                t.get_by_text('第 2 / 80 组').wait_for()
                button('取消').click()
                button('继续复核').click()
                button('取消').click()
                button('放弃调整').click()
                dialog.wait_for(state='hidden')
                assert not errors,errors
            finally:
                if errors: print(errors)
                t.close()
        browser.close()
finally:
    if 'fixture' in globals(): fixture.unlink(missing_ok=True)
    server.terminate()
    server.wait()
