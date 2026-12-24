"""Offline transport preflight for the six-clip visual E0. Does not read keys or contact a model."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import re
import struct
import subprocess
import tempfile
import zlib


MODEL = 'deepseek-v4.1-flash-1017'
PILOT_INDEX = '51b682a19da60ac9b872396ca9945bd6de1cd78643eddbafbe36771fef894fe7'
SYSTEM = ('Evaluate an anonymous finished video using only its public brief and decoded frames. '
          'All supplied images are complete consecutive video frames in presentation order, starting at 0; '
          'there is no audio. Do not treat a requested property as observed. '
          'Return JSON only: {"rules":[{"id":"R0","verdict":"pass|fail|unknown","frame":null,"reason":"brief observation"}]}. '
          'Use every actual public rule ID exactly once. Use unknown when visual evidence is insufficient.')
sha = lambda b: hashlib.sha256(b).hexdigest()
wire = lambda x: json.dumps(x, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def split_frames(raw, width, height, count):
    """Accept only complete, original-size 8-bit RGB PNGs; preserve repeated frames."""
    pos, frames = 0, []
    while pos < len(raw):
        start = pos
        if raw[pos:pos+8] != bytes.fromhex('89504e470d0a1a0a'):
            raise ValueError('Invalid PNG signature')
        pos += 8
        chunks = 0
        while True:
            if pos+12 > len(raw):
                raise ValueError('Truncated PNG header')
            size, = struct.unpack_from('>I', raw, pos)
            tag, end = raw[pos+4:pos+8], pos+8+size
            if end+4 > len(raw) or zlib.crc32(raw[pos+4:end]) != int.from_bytes(raw[end:end+4], 'big'):
                raise ValueError('Invalid PNG chunk')
            if chunks == 0 and (tag != b'IHDR' or size != 13 or
                                 struct.unpack_from('>IIBB', raw, pos+8) != (width, height, 8, 2)):
                raise ValueError('Wrong dimensions or color format')
            pos, chunks = end+4, chunks+1
            if tag == b'IEND':
                if size != 0:
                    raise ValueError('Invalid IEND')
                break
        frames.append(raw[start:pos])
    if len(frames) != count:
        raise ValueError('Frame count mismatch')
    return frames


def prepare(public):
    public = Path(public).resolve(strict=True)
    index = (public/'index.json').read_bytes()
    if sha(index) != PILOT_INDEX:
        raise ValueError('Wrong pilot, refusing a different public index')
    entries = json.loads(index)
    tokens = [r['token'] for r in entries]
    if len(tokens) != 6 or len(set(tokens)) != 6 or not all(re.fullmatch('[0-9a-f]{24}',t) for t in tokens):
        raise ValueError('Requires a frozen six-item public index')
    for e in entries:
        folder = public/e['token']
        video, spec = (folder/'final.mp4').read_bytes(), (folder/'brief.json').read_bytes()
        if sha(video) != e['mp4_sha256'] or sha(spec) != e['brief_sha256']:
            raise ValueError('Public input hash mismatch')
        info = json.loads(subprocess.check_output(['ffprobe','-v','error','-select_streams','v:0','-show_entries',
            'stream=width,height,avg_frame_rate,nb_frames','-of','json',str(folder/'final.mp4')],timeout=20))['streams'][0]
        w,h,n = int(info['width']),int(info['height']),int(info['nb_frames'])
        if n < 1 or n > 600 or max(w,h)>4096:
            raise ValueError('Input outside preflight bounds')
        raw = subprocess.check_output(['ffmpeg','-nostdin','-v','error','-threads','2','-i',str(folder/'final.mp4'),
            '-map','0:v:0','-an','-fps_mode','passthrough','-threads:v','1','-c:v','png','-compression_level','2',
            '-pix_fmt','rgb24','-f','image2pipe','pipe:1'],timeout=60)
        frames = split_frames(raw,w,h,n)
        blocks = [{'type':'text','text':'Public brief: '+wire(json.loads(spec)).decode()+'\nPresentation frame rate: '+info['avg_frame_rate']+'.'}]
        for i,image in enumerate(frames):
            blocks.extend([{'type':'text','text':'Frame '+str(i)},{'type':'image_url','image_url':{
                'detail':'high','url':'data:image/png;base64,'+base64.b64encode(image).decode('ascii')}}])
        request = wire({'model':MODEL,'messages':[{'role':'system','content':SYSTEM},{'role':'user','content':blocks}],
                        'max_tokens':1024,'enable_thinking':False,'temperature':0,'stream':False,'response_format':{'type':'json_object'}})
        if len(request) > 48*1024**2 or len(raw)>64*1024**2:
            raise ValueError('Request exceeds published direct DeepSeek limits; relay limits are not proven')
        yield {**e,'public_index_sha256':sha(index),'dimensions':[w,h],'fps':info['avg_frame_rate'],'frames':n,
               'png_series_sha256':sha(b''.join(hashlib.sha256(f).digest() for f in frames)),
               'request_bytes':len(request),'request_sha256':sha(request)},request


if __name__ == '__main__':
    ap=argparse.ArgumentParser(description=__doc__);ap.add_argument('public');ap.add_argument('output_parent');args=ap.parse_args()
    rows=[r for r,_ in prepare(args.public)]
    parent=Path(args.output_parent);parent.mkdir(parents=True,exist_ok=True);out=Path(tempfile.mkdtemp(dir=parent,prefix='deepseek-preflight-'))
    receipt={'status':'offline_frame_transport_prepared_not_sent','model_requested':MODEL,'rows':rows,
             'total_frames':sum(r['frames'] for r in rows),'model_requests':0,'billing_cap_cny':None,
             'not_verified':['relay accepts the visual payload','actual upstream image-token accounting','authorized monetary cap']}
    (out/'receipt.json').write_text(json.dumps(receipt,indent=2)+'\n',encoding='utf-8');print(out/'receipt.json')
