// Narrow, explicitly deterministic repair for one authoring parameter. Never mutates the task/contract.
export function timingPatch(report) {
  if(report.verdict!=='fail'||report.diagnostics.length!==1) return null;
  const d=report.diagnostics[0], delta=d.delta_frames;
  if(d.check_id!=='T03_visible_interval'||d.target!=='caption'||!delta||delta[0]!==delta[1]||!Number.isInteger(delta[0])||delta[0]===0) return null;
  return {parameter:'captionOffset', adjustment:-delta[0]};
}
