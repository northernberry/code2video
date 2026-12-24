"""Offline pre-registration: reserve both arms before EACH pair, no model call here."""
from decimal import Decimal
import json
from pathlib import Path
import argparse
from deepseek_e0_plan import sha


ARMS=('video','video_measurement')
INPUT_RATE,OUTPUT_RATE=Decimal('2.188'),Decimal('8.75')
POST=Decimal('2.20') # ceil(1M x input + 1,024 x output)
PROPOSED=Decimal('10.00')


def admit_pair(total_cap,spent):
    if not total_cap.is_finite() or total_cap<=0 or set(spent)!=set(ARMS): raise ValueError('Missing positive total cap or arm ledger')
    if any(not v.is_finite() or v<0 or v>total_cap/2 for v in spent.values()): raise ValueError('Invalid arm spending')
    return all(spent[a]+2*POST<=total_cap/2 for a in ARMS)


def freeze(root):
    p=lambda name:json.loads((root/name).read_bytes())
    protocol=p('protocol.json');c=p('cells.json');w=p('wire.json')
    if len(c)!=8 or protocol['cells_sha256']!=w['cells_sha256'] or w['cells_sha256']!=sha((root/'cells.json').read_bytes()):raise ValueError('Stale panel')
    truth={r['token']:r for r in p('inputs.json')};pair_rows=[]
    for task,clean,first in [('stats',True,'video'),('quote',False,'video'),('stats',False,'video_measurement'),('quote',True,'video_measurement')]:
        hits=[(i,x) for i,x in enumerate(c) if truth[x['case_token']]['task']==task and truth[x['case_token']]['clean'] is clean]
        if len(hits)!=2 or {x['arm'] for _,x in hits}!=set(ARMS):raise ValueError('Missing peer')
        hits.sort(key=lambda t:t[1]['arm']!=first);x,y=(v for _,v in hits)
        for k in ['case_token','model','frame_count','mp4_sha256','brief_sha256','review_system_sha256','edit_instruction_sha256','entry_sha256','review_output_limit','edit_output_limit','edit_opportunities','max_posts']:
            if x[k]!=y[k]:raise ValueError('Unmatched opportunity')
        vals=w['pairs'][x['case_token']];
        if vals[x['arm']]['image_blocks_sha256']!=vals[y['arm']]['image_blocks_sha256'] or vals[x['arm']]['request_sha256']==vals[y['arm']]['request_sha256']:raise ValueError('Manipulation, pixel identity or wire mismatch')
        pair_rows.append([i for i,_ in hits])
    if sorted(i for pair in pair_rows for i in pair)!=list(range(8)):raise ValueError('Bad schedule')
    out={'status':'unexecuted_waiting_for_new_cost_cap','wire_sha256':sha((root/'wire.json').read_bytes()),'model_calls':0,
         'pair_order':pair_rows,'ordering_note':'Final schedule before any call; replaces the initial planning permutation, counters first-arm position across both task and truth, keeps each pair adjacent.',
         'reservation_per_post_cny':str(POST),'maximum_posts_per_arm_per_pair':2,'total_cap_proposed_not_authorized_cny':str(PROPOSED),
         'proposed_arm_cap_cny':str(PROPOSED/2),'maximum_posts':16,'retries':0,'max_output_tokens_per_post':1024,
         'release_policy':'Reserve 4.40 CNY per arm at the start of each pair; settle only audited tokens at conservative rates. Stop before either peer if either balance is insufficient. No retry/fallback/automatic continuation under unknown spend.'}
    with (root/'admission.json').open('x') as f:json.dump(out,f,indent=2);f.write('\n')
    return out


if __name__=='__main__':
    ap=argparse.ArgumentParser(description=__doc__);ap.add_argument('plan',type=Path);a=ap.parse_args();print(json.dumps(freeze(a.plan)))
