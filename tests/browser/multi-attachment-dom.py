"""Cross-platform local Chromium DOM fixture for the real ChatGPT attachment-set scanner.
No remote account access or live message sends occur.
"""
from pathlib import Path
import tempfile
import atexit
import json
import shutil
import sys
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
NAMES = [f'参考文件{i}.txt' for i in range(1, 6)]
EXE = next((str(p) for p in [Path(r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'), Path(r'C:\Program Files\Microsoft\Edge\Application\msedge.exe')] if p.exists()), None) or shutil.which('chromium') or shutil.which('google-chrome')

def html(names):
    cards = ''.join(f'<div data-testid="attachment-preview" class="attach"><span>{name}</span><button aria-label="Remove file">x</button></div>' for name in names)
    return f'''<!doctype html><html><body><main><article>历史回答</article></main>
<div id="composer-shell"><form id="composer-form" data-chatgpt-composer onsubmit="return false">
<input type="file" multiple><div class="attachments">{cards}</div>
<div id="prompt-textarea" contenteditable="true" role="textbox"> </div>
<button data-testid="send-button" type="button" aria-label="Send">发送</button>
</form></div></body></html>'''


FIXTURES = {
    'five_names': (NAMES, 'match'),
    'missing_name': (NAMES[:2]+NAMES[3:], 'missing'),
    'extra_name': (NAMES+['外来的文件.txt'], 'conflict'),
    'duplicate_preview': (NAMES+[NAMES[1]], 'conflict'),
    'counter_alias': (NAMES[:1]+['参考文件2 (9).txt']+NAMES[2:], 'match'),
    'wrong_extension': (NAMES[:2]+['参考文件3.md']+NAMES[3:], 'conflict'),
}

results={}
REAL=(ROOT/'tests/fixtures/chatgpt-real-attachments.html').read_text(encoding='utf-8')
REAL_NAMES=['姜洛璃.md','苏浅浅.md','云溪.md']
# The saved markup carries only utility class names, so give every candidate a size
# for getBoundingClientRect(); the scanner itself only reads text and structure.
REAL_CSS='<style>form span,form div,form p,form a{display:block;min-width:8px;min-height:8px}</style>'
with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=EXE,headless=True) if EXE else p.chromium.launch(headless=True)
    for label,(names,expected) in FIXTURES.items():
        page=browser.new_page()
        page.set_content(html(names))
        page.add_script_tag(content=(ROOT/'shared/platforms.js').read_text(encoding='utf-8'))
        page.add_script_tag(content=(ROOT/'shared/model.js').read_text(encoding='utf-8'))
        page.evaluate("window.PromptChainMessages={read:()=>({messages:[]})};PromptFlowModel.platforms.providerFor=()=> 'chatgpt'")
        page.add_script_tag(content=(ROOT/'content/supervisor-engine.js').read_text(encoding='utf-8'))
        result=page.evaluate('''names => {
          const refs=names.map((name,i)=>({id:'f'+i,name,size:3,mimeType:'text/plain'}));
          const scan=PromptFlowSupervisor.scanAttachmentSet(PromptFlowSupervisor.composer(),refs);
          return {state:scan.state,cardCount:scan.cardCount,extras:scan.extras,files:scan.files.map(item=>({name:item.name,state:item.state,alias:item.alias})),collisions:scan.collisions};
        }''',NAMES)
        results[label]={'expected':expected,'observed':result}
        page.close()
    # Real ChatGPT markup captured from a live composer: three cards in one row,
    # remove buttons always present but visually hidden (opacity-0).
    page=browser.new_page()
    page.set_content('<!doctype html><html><head>'+REAL_CSS+'</head><body>'+REAL+'</body></html>')
    page.add_script_tag(content=(ROOT/'shared/platforms.js').read_text(encoding='utf-8'))
    page.add_script_tag(content=(ROOT/'shared/model.js').read_text(encoding='utf-8'))
    page.evaluate("window.PromptChainMessages={read:()=>({messages:[]})};PromptFlowModel.platforms.providerFor=()=> 'chatgpt'")
    page.add_script_tag(content=(ROOT/'content/supervisor-engine.js').read_text(encoding='utf-8'))
    real_result=page.evaluate('''names => {
      const refs=names.map((name,i)=>({id:'f'+i,name,size:3,mimeType:'text/markdown'}));
      const form=document.querySelector('form');
      const scan=PromptFlowSupervisor.scanAttachmentSet(form,refs);
      return {state:scan.state,cardCount:scan.cardCount,extras:scan.extras,files:scan.files.map(item=>({name:item.name,state:item.state,hits:item.hits}))};
    }''',REAL_NAMES)
    results['real_chatgpt_three_cards']={'expected':'match','observed':real_result}
    page.close()
    # The composer announces a filename while the real card is still visible.
    # The announcement may also be the only text left after the card disappears.
    page=browser.new_page()
    page.set_content(html(['sample.txt']))
    for source in ['shared/platforms.js', 'shared/model.js']:
        page.add_script_tag(content=(ROOT/source).read_text(encoding='utf-8'))
    page.evaluate("window.PromptChainMessages={read:()=>({messages:[]})};PromptFlowModel.platforms.providerFor=()=> 'chatgpt'")
    page.add_script_tag(content=(ROOT/'content/supervisor-engine.js').read_text(encoding='utf-8'))
    states=page.evaluate("""() => {
      const form=document.querySelector('form'), file=form.querySelector('.attach'), ref={name:'sample.txt'};
      const sample=()=>{
        const one=PromptFlowSupervisor.scanAttachment(form,ref);
        const set=PromptFlowSupervisor.scanAttachmentSet(form,[ref]);
        return [one.state,one.cards.length,set.state,set.cardCount,one.alias||''];
      };
      const editor=form.querySelector('#prompt-textarea');
      const shell=document.createElement('div');
      editor.replaceWith(shell);
      shell.append(editor);
      editor.innerHTML='<p>参考 notes.md 和 config.json，执行 tool.py。</p>';
      const withDraft=sample();
      file.remove();
      const draftOnly=sample();
      form.prepend(file);
      editor.textContent='';
      const status=document.createElement('div');
      status.setAttribute('role','status');
      status.setAttribute('aria-atomic','true');
      status.innerHTML='<span>正在处理 sample.txt</span>';
      form.append(status);
      const rows={withDraft,draftOnly,processing:sample()};
      file.remove();
      rows.statusOnly=sample();
      form.prepend(file);
      file.querySelector('span').textContent='other.txt';
      rows.wrongFile=sample();
      file.querySelector('span').textContent='sample(1).txt';
      rows.renamed=sample();
      status.textContent='';
      rows.finished=sample();
      file.querySelector('span').textContent='sample.txt';
      form.prepend(file.cloneNode(true));
      rows.duplicate=sample();
      return rows;
    }""")
    assert states['withDraft']==['match',1,'match',1,''],states
    assert states['draftOnly']==['none',0,'missing',0,''],states
    assert states['processing']==['match',1,'match',1,''],states
    assert states['statusOnly']==['none',0,'missing',0,''],states
    assert states['wrongFile']==['mismatch',1,'conflict',1,''],states
    assert states['renamed']==states['finished']==['match',1,'match',1,'sample(1).txt'],states
    assert states['duplicate']==['mismatch',2,'conflict',2,''],states
    page.close()
    # ChatGPT rewrites characters that are unsafe in a filename (：，、 become _),
    # so the card text no longer equals the stored name.
    sanitized=['穿书反派_修为尽失_女主逆推.txt','我杂役弟子_女主怎么全跑过来了.txt']
    page=browser.new_page()
    page.set_content(html(sanitized))
    page.add_script_tag(content=(ROOT/'shared/platforms.js').read_text(encoding='utf-8'))
    page.add_script_tag(content=(ROOT/'shared/model.js').read_text(encoding='utf-8'))
    page.evaluate("window.PromptChainMessages={read:()=>({messages:[]})};PromptFlowModel.platforms.providerFor=()=> 'chatgpt'")
    page.add_script_tag(content=(ROOT/'content/supervisor-engine.js').read_text(encoding='utf-8'))
    sanitized_result=page.evaluate('''names => {
      const refs=names.map((name,i)=>({id:'f'+i,name,size:3,mimeType:'text/plain'}));
      const scan=PromptFlowSupervisor.scanAttachmentSet(PromptFlowSupervisor.composer(),refs);
      return {state:scan.state,cardCount:scan.cardCount,extras:scan.extras,files:scan.files.map(item=>({name:item.name,state:item.state,strength:item.strength}))};
    }''',['穿书反派：修为尽失，女主逆推.txt','我杂役弟子，女主怎么全跑过来了.txt'])
    results['sanitised_filenames']={'expected':'match','observed':sanitized_result}
    page.close()
    browser.close()
failed=[name for name,row in results.items() if row['observed']['state']!=row['expected']]
print(json.dumps({'status':'PASS' if not failed else 'FAIL','cases':results},ensure_ascii=False,indent=2))
if failed:
    print('FAILED:',','.join(failed),file=sys.stderr)
    sys.exit(1)
