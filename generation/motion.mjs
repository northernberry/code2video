// One source per scalar channel; evaluate the same state on seek and playback.
// Offsets are constants at the bind frame, never functions of the current frame.
export function compileMotion({tracks, links}, frames) {
  if (!Number.isSafeInteger(frames) || frames < 1 || frames > 14400) throw Error('Invalid clock');
  if (!Array.isArray(tracks) || !Array.isArray(links) || tracks.length + links.length > 128) throw Error('Invalid motion graph');
  const sources = new Map(), order = [], visiting = new Set(), done = new Set();
  const validFrame = f => Number.isSafeInteger(f) && f >= 0 && f < frames;
  function add(item, keys) {
    if (!item || Object.keys(item).length !== keys.length || !keys.every(k => Object.hasOwn(item, k))) throw Error('Unexpected motion fields');
    if (typeof item.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(item.id) || sources.has(item.id)) throw Error('Invalid or duplicate channel');
    sources.set(item.id, item);
  }
  for (const t of tracks) {
    add(t, ['id','keys']);
    if (!Array.isArray(t.keys) || !t.keys.length || !t.keys.every((k,i) => Array.isArray(k) && k.length === 2 &&
      validFrame(k[0]) && Number.isFinite(k[1]) && (!i || k[0] > t.keys[i-1][0]))) throw Error('Bad keyframes: '+t.id);
  }
  for (const l of links) {
    add(l, ['id','source','gain','at','value']);
    if (!Number.isFinite(l.gain) || l.gain === 0 || !validFrame(l.at) || !Number.isFinite(l.value)) throw Error('Bad link: '+l.id);
  }
  function visit(id) {
    if (done.has(id)) return;
    if (visiting.has(id)) throw Error('Motion cycle: '+id);
    const node = sources.get(id);
    if (!node) throw Error('Missing source: '+id);
    visiting.add(id);
    if (!node.keys) visit(node.source);
    visiting.delete(id);
    done.add(id);
    order.push(node);
  }
  for (const id of sources.keys()) visit(id);
  const bindings = new Map();
  function sample(f, limit = order.length) {
    if (!validFrame(f)) throw Error('Frame outside composition');
    const values = Object.create(null);
    for (let i = 0; i < limit; i++) {
      const node = order[i];
      if (node.keys) {
        const k = node.keys;
        const j = k.findIndex(([frame]) => frame >= f);
        if (j <= 0) values[node.id] = k.at(j)[1];
        else {
          const [a,x] = k[j-1], [b,y] = k[j];
          values[node.id] = x + (y-x) * ((f-a)/(b-a));
        }
      } else {
        values[node.id] = node.value + node.gain * (values[node.source] - bindings.get(node.id));
      }
      if (!Number.isFinite(values[node.id])) throw Error('Non-finite state: '+node.id);
    }
    return Object.freeze(values);
  }
  order.forEach((l,i) => { if (!l.keys) bindings.set(l.id, sample(l.at, i)[l.source]); });
  return sample;
}
