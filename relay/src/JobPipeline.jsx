import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Clock, Minus, RotateCcw, TriangleAlert, X } from 'lucide-react';

const icons = { done: Check, failed: X, waiting: Clock, redo: RotateCcw, review_needed: TriangleAlert, skipped: Minus };
const laneNames = { backend: 'Backend', frontend: 'Frontend' };
const arcHeight = 44;
const wideMin = 700;

function columnsOf(nodes) {
  const cols = [];
  for (const node of nodes) {
    const id = node.lane === 'main' ? node.key : 'work';
    let col = cols.find(item => item.id === id);
    if (!col) cols.push(col = { id, nodes: [] });
    col.nodes.push(node);
  }
  return cols;
}

const prefersReducedMotion = () => typeof window !== 'undefined' &&
  Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

function Arc({ edge, width, fromX, toX, run, reduced, single }) {
  const above = edge.side === 'above';
  const y = above ? arcHeight : 0;
  const peak = above ? 2 : arcHeight - 2;
  const d = `M ${fromX} ${y} C ${fromX} ${peak}, ${toX} ${peak}, ${toX} ${y}`;
  const label = (single ? 'ลงมือทำ' : laneNames[edge.lane]) + ' ×' + edge.count;
  return <div className={'pl-arc ' + edge.side + (edge.dimmed ? ' dimmed' : '')} style={{ height: arcHeight }}>
    <svg width={width} height={arcHeight} viewBox={`0 0 ${width} ${arcHeight}`} aria-hidden="true" focusable="false">
      <path d={d} className="pl-arc-path" fill="none" />
      <path d={above ? `M ${toX - 5} ${y - 7} L ${toX} ${y} L ${toX + 5} ${y - 7}` : `M ${toX - 5} ${y + 7} L ${toX} ${y} L ${toX + 5} ${y + 7}`}
        className="pl-arc-head" fill="none" />
      {run && !reduced ? <circle r="5" className="pl-arc-runner" key={'run' + edge.count}>
        <animateMotion path={d} dur="1.1s" begin="0s" fill="freeze" />
      </circle> : null}
    </svg>
    <span className="pl-arc-count" style={{ left: (fromX + toX) / 2 }}>{label}</span>
  </div>;
}

export default function JobPipeline({ pipeline, onAction }) {
  const { summary, nodes, edges, backEdges, single, frozen } = pipeline;
  const cols = columnsOf(nodes);
  const trackRef = useRef(null);
  const [width, setWidth] = useState(0);
  const [bounce, setBounce] = useState({});
  const [runs, setRuns] = useState({});
  const previous = useRef(null);
  const reduced = prefersReducedMotion();

  useLayoutEffect(() => {
    const element = trackRef.current;
    if (!element) return undefined;
    const read = () => setWidth(element.clientWidth);
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const nodeSignature = nodes.map(node => node.key + ':' + node.status).join('|');
  const backSignature = backEdges.map(edge => edge.lane + ':' + edge.count).join('|');
  useEffect(() => {
    const snapshot = {
      nodes: Object.fromEntries(nodes.map(node => [node.key, node.status])),
      back: Object.fromEntries(backEdges.map(edge => [edge.lane, edge.count]))
    };
    const before = previous.current;
    previous.current = snapshot;
    // Nothing plays on first render: only a change seen while the page is open animates.
    if (!before) return undefined;
    const changed = Object.fromEntries(Object.keys(snapshot.nodes)
      .filter(key => before.nodes[key] !== undefined && before.nodes[key] !== snapshot.nodes[key]).map(key => [key, true]));
    const ran = Object.fromEntries(Object.keys(snapshot.back).filter(lane => snapshot.back[lane] > (before.back[lane] || 0)).map(lane => [lane, true]));
    if (!Object.keys(changed).length && !Object.keys(ran).length) return undefined;
    setBounce(changed);
    setRuns(ran);
    const timer = setTimeout(() => { setBounce({}); setRuns({}); }, 1600);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodeSignature, backSignature]);

  const wide = width >= wideMin;
  const columnX = id => (cols.findIndex(col => col.id === id) + 0.5) * width / cols.length;
  const arc = side => {
    const edge = backEdges.find(item => item.side === side);
    return wide && edge ? <Arc edge={edge} width={width} fromX={columnX('review')} toX={columnX('work')}
      run={Boolean(runs[edge.lane])} reduced={reduced} single={single} /> : null;
  };
  const two = cols.some(col => col.id === 'work' && col.nodes.length > 1);

  return <section className={'pipeline' + (frozen ? ' frozen' : '')} aria-label="เส้นทางงาน">
    <div className={'pl-summary ' + summary.tone} role="status">
      <p>{summary.text}</p>
      {summary.action && onAction ? <button type="button" className="button primary" onClick={() => onAction(summary.action)}>
        {summary.action.label}</button> : null}
    </div>
    <div className="pl-stage">
      {arc('above')}
      <ol ref={trackRef} className={'pl-track' + (two ? ' two' : '')} aria-label="ขั้นตอนการทำงาน"
        style={{ gridTemplateColumns: `repeat(${cols.length}, minmax(0, 1fr))` }}>
        {cols.map((col, index) => <li key={col.id} className={'pl-col' + (col.id === 'work' ? ' work' : '') + (col.nodes.length > 1 ? ' multi' : '')}>
          {col.nodes.map(node => {
            const Icon = icons[node.status];
            const flowing = edges.some(edge => edge.to === node.key && edge.flowing);
            return <div key={node.key} data-status={node.status}
              aria-current={node.status === 'running' ? 'step' : undefined}
              className={'pl-node ' + node.status + (flowing ? ' flowing' : '') + (bounce[node.key] ? ' bounce' : '') +
                (index > 0 ? ' has-in' : '') + (index < cols.length - 1 ? ' has-out' : '')}>
              <span className="pl-dot" aria-hidden="true">{Icon ? <Icon size={15} /> : null}</span>
              <span className="pl-text">
                <strong>{node.label}</strong>
                <small className="pl-status">{node.statusText}</small>
                {node.provider ? <small>{node.provider}</small> : null}
              </span>
            </div>;
          })}
        </li>)}
      </ol>
      {arc('below')}
    </div>
    {backEdges.length ? <ul className="pl-chips" aria-label="การตีกลับจากรีวิว">
      {backEdges.map(edge => <li key={edge.lane} className={edge.dimmed ? 'dimmed' : ''}>
        <RotateCcw size={13} aria-hidden="true" />
        {(single ? 'ลงมือทำ' : laneNames[edge.lane]) + ' ถูกตีกลับ ' + edge.count + ' ครั้ง' + (edge.dimmed ? ' (ผ่านมาแล้ว)' : ' (กำลังแก้)')}
      </li>)}
    </ul> : null}
  </section>;
}
