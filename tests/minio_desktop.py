"""Native MinIO desktop scenarios, invoked from the private full application suite."""
import hashlib,json,os,select,subprocess,time,urllib.error,urllib.request
from pathlib import Path
from fixtures.minio_server import MinioFixture

def verify(driver,private,processes,needles,check,snapshot,new_profile,profile_action,open_profile,saved_modal_closed,start_app,stop_app,restart_keyring):
    assert os.environ.get('DISPLAY')==':196','GUI automation requires the private display'
    xdotool=os.environ.get('OPSPIER_XDOTOOL','xdotool')
    fixture=MinioFixture(os.environ.get('OPSPIER_MINIO_SERVER',''))
    processes.append(fixture.process);needles.extend([fixture.access.encode(),fixture.secret.encode()])
    inputs=private/'minio-inputs';inputs.mkdir()
    source=inputs/'report space.txt';source.write_bytes(b'file chooser upload\0'+bytes(range(256)))
    dragged=inputs/'报告.txt';dragged.write_bytes('通过原生拖入上传'.encode())
    big=inputs/'multipart.bin';big.write_bytes(bytes(range(256))*(9*1024*1024//256))
    def row(key):return driver.wait("return [...document.querySelectorAll('.workspace:not([hidden]) .ant-table-tbody tr')].find(e=>e.textContent.includes(arguments[0]))",key)
    def action(key,label):
        button='操作' if label in ['下载','删除'] else label
        driver.click(driver.wait(r"return [...arguments[0].querySelectorAll('button')].find(e=>e.textContent.replace(/\s/g,'')===arguments[1]&&!e.disabled)",row(key),button))
        if label in ['下载','删除']:
            driver.click(driver.wait(r"return [...document.querySelectorAll('[role=menuitem]')].find(e=>e.getClientRects().length&&e.textContent.replace(/\s/g,'')===arguments[0])",label))
    def field(selector,value):driver.fill(selector,value)
    def destination(prefix):field('.workspace:not([hidden]) [aria-label=对象前缀]',prefix);driver.button('打开前缀');driver.wait("return !document.querySelector('.workspace:not([hidden]) .ant-spin-spinning')");time.sleep(.1)
    def idle():driver.wait("return [...document.querySelectorAll('.workspace:not([hidden]) button')].some(e=>e.textContent==='上传文件'&&!e.disabled)",timeout=25)
    def native_choose(title,path):
        deadline=time.monotonic()+8;windows=[]
        while not windows:
            windows=subprocess.run([xdotool,'search','--all','--onlyvisible','--name',title],capture_output=True,text=True).stdout.split()
            if time.monotonic()>deadline:raise AssertionError('owned native file dialog unavailable')
            time.sleep(.1)
        subprocess.run([xdotool,'windowfocus','--sync',windows[-1]],check=True)
        subprocess.run([xdotool,'key','--clearmodifiers','alt+n' if title=='保存 MinIO 文件' else 'ctrl+l'],check=True)
        if title=='保存 MinIO 文件':subprocess.run([xdotool,'key','--clearmodifiers','ctrl+a'],check=True)
        subprocess.run([xdotool,'type','--clearmodifiers',str(path)],check=True)
        subprocess.run([xdotool,'key','Return'],check=True);time.sleep(.4)
        still_open=subprocess.run([xdotool,'search','--all','--onlyvisible','--name',title],capture_output=True,text=True).stdout.split()
        if still_open:subprocess.run([xdotool,'key','Return'],check=True)
    def drag(path):
        before_drop=driver.js('return window.__minioNativeDrops||0')
        helper=subprocess.Popen(['/usr/bin/python3',str(Path(__file__).parent/'fixtures/drag_source.py')],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,start_new_session=True);processes.append(helper)
        helper.stdin.write(json.dumps({'path':str(path)}).encode()+b'\n');helper.stdin.flush();assert helper.stdout.readline().strip()==b'ready'
        windows=[];deadline=time.monotonic()+5
        while not windows:
            windows=subprocess.run([xdotool,'search','--all','--onlyvisible','--pid',str(helper.pid),'--name','OPS fixture file drag'],capture_output=True,text=True).stdout.split()
            if time.monotonic()>deadline:raise AssertionError('owned drag source unavailable')
            time.sleep(.1)
        raw=subprocess.check_output([xdotool,'getwindowgeometry','--shell',windows[-1]],text=True);geometry={k:int(v) for k,v in (line.split('=',1) for line in raw.splitlines())}
        sx=geometry['X']+geometry['WIDTH']//2;sy=geometry['Y']+geometry['HEIGHT']//2
        bounds=driver.js("const r=document.querySelector('.workspace:not([hidden])').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+100};")
        frame=driver.cmd('GET','/window/rect');tx=int(frame['x']+bounds['x']);ty=int(frame['y']+bounds['y'])
        subprocess.run([xdotool,'mousemove','--sync',str(sx),str(sy),'mousedown','1'],check=True);time.sleep(.2)
        for part in [.05,.15,.35,.6,.8,1]:
            subprocess.run([xdotool,'mousemove','--sync',str(int(sx+(tx-sx)*part)),str(int(sy+(ty-sy)*part))],check=True);time.sleep(.15)
        time.sleep(.4);subprocess.run([xdotool,'mouseup','1'],check=True);time.sleep(.3)
        events=[]
        while select.select([helper.stdout],[],[],.1)[0]:
            event=helper.stdout.readline().decode().strip()
            if event in ['begin','end','data','failed']:events.append(event)
            else:break
        driver.wait('return window.__minioNativeDrops>arguments[0]',before_drop)
        helper.terminate();helper.wait(timeout=3);assert 'begin' in events,'native GTK drag source must initiate the drag'
    def completed(direction='上传'):driver.wait("const t=document.querySelector('.workspace:not([hidden]) [data-testid=minio-transfer]')?.textContent||'';return t.includes('已完成')&&t.includes(arguments[0])",direction,timeout=30);idle()
    def path_labels(*labels):
        driver.wait("return JSON.stringify([...document.querySelectorAll('.workspace:not([hidden]) [aria-label=MinIO路径] li:not([aria-hidden=true])')].map(e=>e.textContent.trim()))===JSON.stringify(arguments[0])", list(labels))
    def bucket_index():
        row('fixture-bucket');row('second-bucket')
        assert not driver.js("return !!document.querySelector('.workspace:not([hidden]) [aria-label=对象前缀]')")
    try:
        fixture.request('PUT','/fixture-bucket/folder/2026/July/nested.txt',b'nested file')
        fixture.request('PUT','/second-bucket/second-only.txt',b'second bucket file')
        for name, content in {'config.xml': b'<example>literal</example>', 'settings.yaml': b'test: true\n'}.items():
            fixture.request('PUT',f'/fixture-bucket/folder/previews/{name}',content)
        for name, options in [('sample.png',['-frames:v','1','-threads','1']),
                              ('sample.jpg',['-frames:v','1','-threads','1']),
                              ('sample.mp4',['-t','8','-c:v','libx264','-pix_fmt','yuv420p','-movflags','+faststart','-threads','1']),
                              ('sample.webm',['-t','3','-c:v','libvpx','-threads','1'])]:
            output=inputs/name
            subprocess.run(['ffmpeg','-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=160x96:rate=12',*options,str(output)],check=True,timeout=15)
            fixture.request('PUT',f'/fixture-bucket/folder/previews/{name}',output.read_bytes())
        start_app('E-minio')
        capture=driver.js('window.__minioNativeDrops=0;return window.__TAURI_INTERNALS__.transformCallback(()=>window.__minioNativeDrops++)')
        driver.ipc('plugin:event|listen',{'event':'tauri://drag-drop','target':{'kind':'Webview','label':'main'},'handler':capture})
        new_profile('MinIO')
        for name,value in {'name':'对象测试','endpoint':fixture.endpoint,'bucket':'fixture-bucket','accessKey':fixture.access,'secretKey':'wrong-fixture-only'}.items():field('.ant-modal #'+name,value)
        before=len(driver.ipc('profiles_list')['profiles']);driver.button('测试连接');driver.wait("return [...document.querySelectorAll('[data-testid=connection-test-result]')].some(e=>e.getClientRects().length&&!e.textContent.includes('测试连接成功'))")
        field('.ant-modal #secretKey',fixture.secret);driver.button('测试连接');driver.text('测试连接成功');assert len(driver.ipc('profiles_list')['profiles'])==before
        driver.button('保存连接');saved_modal_closed();open_profile('对象测试');bucket_index()
        snapshot('09-minio-buckets.png')
        driver.button('fixture-bucket');path_labels('存储桶','fixture-bucket');row('folder/')
        driver.button('folder/');driver.button('2026/');driver.button('July/');row('nested.txt')
        path_labels('存储桶','fixture-bucket','folder','2026','July')
        assert driver.element('[aria-label=MinIO路径] [aria-current=page]')
        snapshot('09-minio-breadcrumbs.png')
        driver.button('folder');row('hello.txt');row('2026/');path_labels('存储桶','fixture-bucket','folder')
        driver.button('fixture-bucket');row('folder/');path_labels('存储桶','fixture-bucket')
        driver.button('存储桶');bucket_index();driver.button('second-bucket');row('second-only.txt')
        path_labels('存储桶','second-bucket')
        driver.button('存储桶');bucket_index();driver.button('fixture-bucket');row('folder/')
        check('MinIO-bucket-index-and-clickable-ancestors-return-to-the-selected-level')
        driver.cmd('POST','/window/rect',{'height':780})
        visible_rows="return [...document.querySelectorAll('.workspace:not([hidden]) .ant-table-tbody tr[data-row-key]')].map(e=>e.dataset.rowKey)"
        row('page-000.txt')
        assert len(driver.js(visible_rows))==20,'MinIO must render only the first 20 objects before scrolling'
        scroll_selector='[data-testid=minio-object-scroll]'
        scroll=driver.element(scroll_selector)
        driver.wait("return arguments[0].scrollHeight>arguments[0].clientHeight",scroll)
        for count in [40,60,80,100,120,140,160,180,200,206]:
            driver.js("arguments[0].scrollTop=arguments[0].scrollHeight",scroll)
            driver.wait("return document.querySelector('[data-testid=minio-loaded-count]')?.textContent.includes(' '+arguments[0]+' ')",count)
        keys=driver.js(visible_rows)
        assert len(keys)==206 and set(keys)=={'folder/',*(f'page-{i:03}.txt' for i in range(205))}
        assert not driver.js("return !![...document.querySelectorAll('.workspace:not([hidden]) button')].find(e=>e.textContent.trim()==='加载更多')")
        driver.button('刷新对象')
        row('folder/')
        assert len(driver.js(visible_rows))==20 and driver.js("return arguments[0].scrollTop===0",scroll)
        driver.js("arguments[0].scrollTop=arguments[0].scrollHeight",scroll)
        driver.button('folder/');row('hello.txt')
        assert set(driver.js(visible_rows))=={'folder/2026/','folder/hello.txt','folder/previews/'}
        driver.button('fixture-bucket');row('folder/')
        driver.cmd('POST','/window/rect',{'height':1060})
        check('MinIO-scroll-fetches-20-at-a-time-and-resets-cleanly-per-directory')
        check('MinIO-real-server-invalid-key-correct-key-test-save-list-buckets-and-paged-objects')
        driver.button('folder/');driver.button('previews/');row('config.xml')
        assert not driver.js("return [...document.querySelectorAll('.workspace:not([hidden]) button')].some(e=>e.textContent==='上级目录')")
        assert driver.js(r"return [...arguments[0].querySelectorAll('button')].map(e=>e.textContent.replace(/\s/g,''))",row('config.xml'))==['预览','操作']
        action('config.xml','操作')
        driver.wait("return [...document.querySelectorAll('[role=menuitem]')].filter(e=>e.getClientRects().length).map(e=>e.textContent.trim()).join(',')==='下载,删除'")
        snapshot('10-minio-object-menu.png')
        action('config.xml','操作')
        check('MinIO-file-row-shows-only-preview-and-the-actions-menu')
        def click_preview_control(selector):
            button=driver.element('[data-testid=minio-preview] '+selector)
            point=driver.wait(
                "const control=arguments[0], box=control.getBoundingClientRect();"
                "const x=box.x+box.width/2,y=box.y+box.height/2;"
                "const panel=control.closest('[data-testid=minio-preview]').getBoundingClientRect();"
                "return Math.abs(panel.right-innerWidth)<1&&control.contains(document.elementFromPoint(x,y))"
                " &&box.top>=document.querySelector('.app-header').getBoundingClientRect().bottom&&{x,y}",button)
            window=subprocess.check_output([xdotool,'search','--onlyvisible','--name','^OpsPier · 运维工作台'],text=True).split()
            assert len(window)==1
            geometry=subprocess.check_output([xdotool,'getwindowgeometry','--shell',window[0]],text=True)
            origin=dict(line.split('=',1) for line in geometry.splitlines())
            x,y=int(int(origin['X'])+point['x']),int(int(origin['Y'])+point['y'])
            subprocess.run([xdotool,'windowfocus','--sync',window[0],'mousemove',str(x),str(y),'click','1'],check=True,timeout=6)
        def close_preview():
            click_preview_control('.ant-drawer-close')
            driver.wait("return !document.querySelector('[data-testid=minio-preview]')")
        for name, value in [('config.xml','<example>literal</example>'),('settings.yaml','test: true')]:
            action(name,'预览')
            driver.wait("return document.querySelector('[data-testid=minio-preview] pre')?.textContent.includes(arguments[0])",value)
            assert not driver.js("return !!document.querySelector('[data-testid=minio-preview] pre example')")
            close_preview()
        for name in ['sample.png','sample.jpg']:
            action(name,'预览')
            driver.wait("return document.querySelector('[data-testid=minio-preview] img')?.naturalWidth===160")
            close_preview()
        action('sample.webm','预览')
        driver.wait("return document.querySelector('[data-testid=minio-preview] video')?.readyState>=2",timeout=20)
        close_preview()
        action('sample.mp4','预览')
        video=driver.element('[data-testid=minio-preview] video')
        assert driver.js("return arguments[0].controls&&!arguments[0].autoplay",video)
        url=driver.js("return arguments[0].src",video)
        file_bytes=(inputs/'sample.mp4').read_bytes()
        request=urllib.request.Request(url,headers={'Range':'bytes=-32'})
        with urllib.request.urlopen(request,timeout=8) as response:
            assert response.status==206 and response.headers['Content-Type']=='video/mp4'
            assert response.headers['Content-Range']==f'bytes {len(file_bytes)-32}-{len(file_bytes)-1}/{len(file_bytes)}'
            assert response.read()==file_bytes[-32:]
        def assert_media_unavailable(headers=None):
            try:
                with urllib.request.urlopen(urllib.request.Request(url,headers=headers or {}),timeout=5):
                    raise AssertionError('preview URL should be unavailable')
            except urllib.error.HTTPError as error:
                assert error.code==404
        assert_media_unavailable({'Host':'not-the-preview-host.test'})
        driver.wait("const v=document.querySelector('[data-testid=minio-preview] video');return v?.readyState>=2 && v.duration>=7",timeout=20)
        driver.js("arguments[0].muted=true;arguments[0].play().catch(()=>{})",video)
        driver.wait("return document.querySelector('[data-testid=minio-preview] video')?.currentTime>0.25",timeout=15)
        driver.js("arguments[0].currentTime=6",video)
        driver.wait("const v=document.querySelector('[data-testid=minio-preview] video');return v?.currentTime>6.1&&!v.seeking",timeout=15)
        snapshot('10-minio-preview-video.png')
        close_preview()
        deadline=time.monotonic()+5
        while True:
            try:
                assert_media_unavailable()
                break
            except AssertionError:
                if time.monotonic()>deadline:raise
                time.sleep(.1)
        action('config.xml','预览')
        click_preview_control('.ant-drawer-extra button')
        preview_target=private/'Downloads/config-preview.xml'
        native_choose('保存 MinIO 文件',preview_target)
        completed('下载')
        assert preview_target.read_bytes()==b'<example>literal</example>'
        close_preview()
        driver.button('fixture-bucket');row('folder/')
        check('MinIO-preview-drawer-renders-XML-YAML-PNG-JPEG-and-plays-seeks-MP4-WebM')
        # All category controls are independent and keep the same running workspace nodes.
        driver.js("window.__categoryNodes=[...document.querySelectorAll('.workspace')];window.__categoryTab=document.querySelector('[role=tab][aria-selected=true]')")
        for name in ['主机与终端','数据库','Kubernetes','对象存储']:
            button=driver.element('[aria-label="收起'+name+'"]');driver.click(button)
            assert driver.js("return arguments[0].getAttribute('aria-expanded')==='false'&&!document.getElementById(arguments[0].getAttribute('aria-controls')).getClientRects().length",button)
        assert driver.js("return window.__categoryNodes.every((e,i)=>e===document.querySelectorAll('.workspace')[i])&&window.__categoryTab===document.querySelector('[role=tab][aria-selected=true]')")
        for name in ['主机与终端','数据库','Kubernetes','对象存储']:driver.click(driver.element('[aria-label="展开'+name+'"]'))
        button=driver.element('[aria-label="收起数据库"]');driver.js('arguments[0].focus()',button)
        driver.cmd('POST','/actions',{'actions':[{'type':'key','id':'category-key','actions':[{'type':'keyDown','value':' '},{'type':'keyUp','value':' '}]}]})
        driver.wait("return document.querySelector('[aria-label=展开数据库]')?.getAttribute('aria-expanded')==='false'");driver.click(driver.element('[aria-label="展开数据库"]'))
        check('all-category-collapse-independent-accessible-keyboard-and-preserves-existing-workspaces')
        destination('uploads/')
        driver.button('上传文件');native_choose('选择上传文件',source);completed();row('report space.txt');assert fixture.request('GET','/fixture-bucket/uploads/report space.txt')==source.read_bytes()
        drag(dragged);completed();row('报告.txt');assert fixture.request('GET','/fixture-bucket/uploads/报告.txt')==dragged.read_bytes();check('MinIO-native-chooser-and-GTK-drag-upload-exact-bytes-including-Unicode')
        source.write_bytes(b'replacement bytes')
        driver.button('上传文件');native_choose('选择上传文件',source);driver.text('覆盖同名对象？');driver.button('取消上传');saved_modal_closed();idle();assert fixture.request('GET','/fixture-bucket/uploads/report space.txt')!=source.read_bytes()
        driver.button('上传文件');native_choose('选择上传文件',source);driver.text('覆盖同名对象？');driver.button('覆盖对象');saved_modal_closed();completed();assert fixture.request('GET','/fixture-bucket/uploads/report space.txt')==source.read_bytes();check('MinIO-overwrite-decline-preserves-object-and-confirm-replaces-it')
        target=private/'Downloads/minio-download.txt'
        action('report space.txt','下载');native_choose('保存 MinIO 文件',target);completed('下载')
        assert target.read_bytes()==source.read_bytes();check('MinIO-native-download-dialog-saves-exact-object-bytes')
        action('报告.txt','删除');driver.text('删除此对象？');driver.button('取消');saved_modal_closed();assert fixture.exists('uploads/报告.txt')
        action('报告.txt','删除');driver.button('删除对象');saved_modal_closed();driver.text('对象已删除');assert not fixture.exists('uploads/报告.txt');check('MinIO-delete-cancel-and-confirm-affect-only-the-selected-object')
        # A >8 MiB file must pass through multipart APIs on the real server.
        driver.button('上传文件');native_choose('选择上传文件',big);completed();assert hashlib.sha256(fixture.request('GET','/fixture-bucket/uploads/multipart.bin')).digest()==hashlib.sha256(big.read_bytes()).digest();check('MinIO-real-multipart-upload-has-identical-content')
        action('multipart.bin','预览');driver.text('此文件格式暂不支持预览，可下载后打开')
        assert driver.element('[data-testid=minio-preview] .ant-drawer-extra button')
        close_preview()
        snapshot('09-minio-files.png')
        profile_action('对象测试','编辑');assert not driver.js("return !!document.querySelector('.minio-dialog #accessKey')||!!document.querySelector('.minio-dialog #secretKey')")
        driver.button('测试连接');driver.text('测试连接成功');field('.ant-modal #endpoint','http://localhost:1');driver.button('测试连接');driver.text('认证目标已变化');driver.button('取消');saved_modal_closed();check('MinIO-edited-Keep-tests-with-saved-keys-but-rejects-target-change')
        guarded=inputs/'guarded.txt';guarded.write_bytes(b'visible workspace only')
        new_profile('MySQL');drag(guarded);time.sleep(.4);assert not fixture.exists('uploads/guarded.txt');driver.button('取消');saved_modal_closed();check('MinIO-native-drop-event-during-connection-modal-does-not-upload')
        new_profile('MinIO')
        for name,value in {'name':'对象另一个','endpoint':fixture.endpoint,'bucket':'second-bucket','accessKey':fixture.access,'secretKey':fixture.secret}.items():field('.ant-modal #'+name,value)
        driver.button('保存连接');saved_modal_closed();open_profile('对象另一个');bucket_index();driver.button('second-bucket');row('second-only.txt');drag(guarded);completed()
        assert fixture.request('GET','/second-bucket/guarded.txt')==guarded.read_bytes()
        assert not fixture.exists('uploads/guarded.txt') and not fixture.exists('guarded.txt');check('MinIO-native-drop-only-uploads-to-the-active-workspace')
        listing=driver.ipc('profiles_list');public=json.dumps(listing).encode();assert fixture.access.encode() not in public and fixture.secret.encode() not in public
        stop_app();start_app('F-minio-app-restart');open_profile('对象测试');driver.button('fixture-bucket');row('folder/');destination('uploads/');row('report space.txt');check('MinIO-reopens-after-application-restart-without-reentering-keys')
        stop_app();restart_keyring();start_app('G-minio-keyring-restart');open_profile('对象测试');driver.button('fixture-bucket');row('folder/');destination('uploads/');row('multipart.bin');check('MinIO-reopens-after-credential-service-restart-without-reentering-keys')
        stop_app()
    finally:
        fixture.close()
