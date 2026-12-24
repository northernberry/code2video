"""Offline pair-payload freeze. Generates NO network requests. Review cannot load source or grader answers."""
import argparse
import base64
from pathlib import Path
import json
import subprocess

from deepseek_e0_plan import sha, wire, split_frames, MODEL


def request_pair(folder, cells):
    """Return ephemeral review bodies for both arms; only common frames, public brief and the arm signal."""
    public = folder/'review'
    video = public/'final.mp4'; brief_bytes = (public/'brief.json').read_bytes()
    if len(cells) != 2 or {c['arm'] for c in cells} != {'video','video_measurement'}:
        raise ValueError('Incomplete arm pair')
    brief = json.loads(brief_bytes); size = brief['delivery']
    rgb = subprocess.check_output(['ffmpeg','-nostdin','-v','error','-threads','2','-i',str(video),'-map','0:v:0','-an','-fps_mode','passthrough','-threads:v','1','-c:v','png','-compression_level','2','-pix_fmt','rgb24','-f','image2pipe','pipe:1'],timeout=60)
    frames = split_frames(rgb,size['width'],size['height'],size['frames']); blocks=[]
    for i,frame in enumerate(frames):
        blocks.extend([{'type':'text','text':'Frame '+str(i)},{'type':'image_url','image_url':{'detail':'high','url':'data:image/png;base64,'+base64.b64encode(frame).decode('ascii')}}])
    imgs = sha(wire(blocks)); common={}; bodies={}; hashes={}
    for c in cells:
        arm=c['arm'];p=json.loads((folder/(arm+'-review.json')).read_bytes())
        if c['mp4_sha256']!=sha(video.read_bytes()) or c['brief_sha256']!=sha(brief_bytes) or c['review_system_sha256']!=sha(p['system'].encode()) or c['review_text_sha256']!=sha(p['text'].encode()):
            raise ValueError('Changed input')
        if c['model']!=MODEL or c['review_output_limit']!=1024 or c['edit_opportunities']!=1 or len(frames)!=c['frame_count']:
            raise ValueError('Unexpected provider or budget')
        obj={'model':MODEL,'messages':[{'role':'system','content':p['system']},{'role':'user','content':[{'type':'text','text':p['text']},*blocks]}],
             'max_tokens':1024,'enable_thinking':False,'temperature':0,'stream':False,'response_format':{'type':'json_object'}}
        data=wire(obj)
        if len(data)>48*1024**2:raise ValueError('Request exceeds reviewed relay bound')
        common[arm]=(obj['messages'][0],p['text']);bodies[arm]=data;hashes[arm]={'request_sha256':sha(data),'request_bytes':len(data),'image_blocks_sha256':imgs}
    a,b=common['video'],common['video_measurement']
    prefix=a[1]+'\nRead-only layout measurement: '
    if a[0]!=b[0] or not b[1].startswith(prefix) or set(json.loads(b[1][len(prefix):]))!={'region','quantity','required_min','observed_min','observed_max','frame_range'}:
        raise ValueError('Arms differ outside diagnostic')
    return hashes,bodies


def freeze(plan):
    protocol=json.loads((plan/'protocol.json').read_bytes());cbytes=(plan/'cells.json').read_bytes();cells=json.loads(cbytes)
    if len(cells)!=8 or sha(cbytes)!=protocol['cells_sha256']:raise ValueError('Plan drift')
    keys=sorted({c['case_token'] for c in cells});results={}
    if len(keys)!=4:raise ValueError('Wrong input count')
    for k in keys:
        hashes,_=request_pair(plan/k,[c for c in cells if c['case_token']==k]);results[k]=hashes
    return {'format':1,'status':'prepared_not_called','review_calls':0,'edit_calls':0,'model':MODEL,
            'cells_sha256':sha(cbytes),'pairs':results,'model_budget_cny':None,'suggested_max_calls':16,'public_review_inputs_only':True}


if __name__=='__main__':
    ap=argparse.ArgumentParser(description=__doc__);ap.add_argument('plan',type=Path);a=ap.parse_args();r=freeze(a.plan)
    with (a.plan/'wire.json').open('x',encoding='utf8') as f:json.dump(r,f,indent=2);f.write('\n')
    print(json.dumps({'cases':len(r['pairs']),'review_contexts':8,'model_calls':0,'sha256':sha((a.plan/'wire.json').read_bytes())}))
