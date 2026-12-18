import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Check, Clock, Minus, RotateCcw, Sparkle, TriangleAlert, X } from 'lucide-react';

const icons = { done: Check, failed: X, waiting: Clock, redo: RotateCcw, review_needed: TriangleAlert, skipped: Minus };
const laneNames = { backend: 'Backend', frontend: 'Frontend' };
const motionDuration = 1100;

function formatStepSpan(ms) {
  if (!(ms >= 0)) return '';
  const total = Math.round(ms / 1000);
  if (total < 60) return total + ' วิ';
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return mins + ' นาที' + (secs ? ' ' + secs + ' วิ' : '');
}

function columnsOf(nodes) {
  const columns = new Map();
  for (const node of nodes) {
    const key = node.lane === 'main' ? node.key : 'work';
    if (!columns.has(key)) columns.set(key, []);
    columns.get(key).push(node);
  }
  return [...columns.values()];
}

function forwardPath(from, to, vertical) {
  if (vertical) {
    const middle = (from.y + to.y) / 2;
    return `M ${from.x} ${from.y} C ${from.x} ${middle}, ${to.x} ${middle}, ${to.x} ${to.y}`;
  }
  const middle = (from.x + to.x) / 2;
  return `M ${from.x} ${from.y} C ${middle} ${from.y}, ${middle} ${to.y}, ${to.x} ${to.y}`;
}

function returnPath(from, to, { width, height, vertical }, above) {
  if (vertical) {
    const direction = above ? -1 : 1;
    const side = above ? 18 : width - 18;
    const bend = Math.min(36, (from.y - to.y) / 3);
    const start = from.x + direction * from.radius;
    const end = to.x + direction * to.radius;
    return `M ${start} ${from.y} Q ${side} ${from.y}, ${side} ${from.y - bend}
      V ${to.y + bend} Q ${side} ${to.y}, ${end} ${to.y}`;
  }
  if (above) {
    return `M ${from.x} ${from.y - from.radius} C ${from.x} 12, ${to.x} 12, ${to.x} ${to.y - to.radius}`;
  }
  // Approach from the outside of both circles to keep the route clear of their labels.
  const bottom = height - 18;
  const middle = (from.x + to.x) / 2;
  const delta = (from.x - to.x) / 5;
  const start = from.x + from.radius * 0.8;
  const end = to.x - to.radius * 0.8;
  return `M ${start} ${from.y + from.radius * 0.6}
    C ${from.x + delta} ${from.y + 30}, ${from.x + delta} ${bottom}, ${middle} ${bottom}
    S ${to.x - delta} ${to.y + 30}, ${end} ${to.y + to.radius * 0.6}`;
}

function ReturnRunner({ path, findings }) {
  const motion = useRef(null);
  useLayoutEffect(() => { motion.current?.beginElement?.(); }, []);
  const radius = Math.max(12, String(findings).length * 4 + 5);
  return <g className="pl-arc-runner">
    <circle r={radius} />
    <text textAnchor="middle" dominantBaseline="central">{findings}</text>
    <animateMotion ref={motion} path={path} dur={motionDuration + 'ms'} begin="indefinite" fill="freeze" />
  </g>;
}

export default function JobPipeline({ pipeline, onAction, now, ProviderIcon }) {
  const { summary, nodes, edges, backEdges, single, frozen, reviewedRound = 0 } = pipeline;
  const columns = columnsOf(nodes);
  const byKey = Object.fromEntries(nodes.map(node => [node.key, node]));
  const stageRef = useRef(null);
  const previous = useRef(null);
  const arrow = useId();
  const [layout, setLayout] = useState(null);
  const [bounce, setBounce] = useState(null);
  const [runs, setRuns] = useState(null);
  const nodeSignature = nodes.map(node => node.key + ':' + node.status).join('|');
  const layoutSignature = JSON.stringify(nodes.map(({ key, statusText, provider }) => [key, statusText, provider]));
  const backSignature = backEdges.map(({ lane, dimmed, reviewRound }) => [lane, dimmed, reviewRound].join(':')).join('|');

  useLayoutEffect(() => {
    const element = stageRef.current;
    const anchors = [...element.querySelectorAll('.pl-anchor')];
    function measure() {
      const bounds = element.getBoundingClientRect();
      const vertical = getComputedStyle(element).getPropertyValue('--pl-vertical').trim() === '1';
      const points = Object.fromEntries(anchors.map(anchor => {
        const dot = anchor.getBoundingClientRect();
        return [anchor.dataset.stage, {
          x: dot.left - bounds.left + dot.width / 2, y: dot.top - bounds.top + dot.height / 2, radius: dot.width / 2
        }];
      }));
      setLayout({ width: bounds.width, height: bounds.height, vertical, points });
    }
    measure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    observer?.observe(element);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [layoutSignature, backEdges.length]);

  useEffect(() => {
    const before = previous.current;
    const statuses = Object.fromEntries(nodes.map(node => [node.key, node.status]));
    previous.current = { statuses, reviewedRound: Math.max(reviewedRound, before?.reviewedRound ?? 0) };
    // The caller keys the component by job ID, so each job's first snapshot only establishes a baseline.
    if (!before) return;
    if (frozen) {
      setBounce(null);
      setRuns(null);
      return;
    }
    const changed = nodes.filter(node => before.statuses[node.key] && before.statuses[node.key] !== node.status);
    if (changed.length) setBounce(new Set(changed.map(node => node.key)));
    const returns = backEdges.filter(edge => !edge.dimmed && edge.reviewRound > before.reviewedRound);
    if (returns.length && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setRuns(Object.fromEntries(returns.map(edge => [edge.lane, edge])));
    }
  }, [nodeSignature, backSignature, frozen, reviewedRound]);

  useEffect(() => {
    if (!bounce) return;
    const timer = setTimeout(() => setBounce(null), 500);
    return () => clearTimeout(timer);
  }, [bounce]);

  useEffect(() => {
    if (!runs) return;
    const timer = setTimeout(() => setRuns(null), motionDuration);
    return () => clearTimeout(timer);
  }, [runs]);

  const points = layout?.points;
  const activeNode = nodes.find(node => node.status === 'running') ?? nodes.find(node => node.status === 'waiting');
  const activeElapsed = activeNode?.startedAt && now ? formatStepSpan(Math.max(0, (activeNode.endedAt ?? now) - activeNode.startedAt)) : '';
  return <section className={'pipeline' + (frozen ? ' frozen' : '')} aria-label="เส้นทางงาน">
    <div className={'pl-summary ' + summary.tone + (activeNode?.providerId ? ' by-' + activeNode.providerId : '')} role="status">
      <div className="pl-summary-main">
        {activeNode?.providerId && ProviderIcon ? <ProviderIcon id={activeNode.providerId} size={18} /> :
          activeNode?.status === 'running' ? <span className="pl-summary-pulse" aria-hidden="true"><Sparkle size={15} /></span> : null}
        <div className="pl-summary-copy">
          <div className="pl-summary-headline">
            <p>{summary.text}</p>
            {activeNode?.model ? <span className="pl-model-chip">{activeNode.model}</span> : null}
          </div>
          {activeNode?.liveDetail ? <small className="pl-live-detail">{activeNode.liveDetail}</small> : null}
        </div>
      </div>
      <div className="pl-summary-right">
        {activeElapsed ? <span className="pl-live-timer"><Clock size={13} aria-hidden="true" />{activeElapsed}</span> : null}
        {summary.action && onAction ? <button type="button" className="button primary" onClick={() => onAction(summary.action)}>
          {summary.action.label}</button> : null}
      </div>
    </div>
    <div ref={stageRef} className={'pl-stage' + (backEdges.length ? ' has-return' : '')}>
      {points ? <svg className="pl-lines" aria-hidden="true" focusable="false">
        <defs><marker id={arrow} viewBox="0 0 8 8" markerWidth="8" markerHeight="8"
          refX="8" refY="4" orient="auto" markerUnits="userSpaceOnUse">
          <path className="pl-arc-head" d="M 1 1 L 7 4 L 1 7" />
        </marker></defs>
        {edges.map(({ from, to, flowing }) => points[from] && points[to] ?
          <path key={from + ':' + to} d={forwardPath(points[from], points[to], layout.vertical)}
            className={'pl-link ' + byKey[to].status + (flowing ? ' flowing' : '')} /> : null)}
        {backEdges.map(edge => {
          if (!points.review || !points[edge.lane]) return null;
          const path = returnPath(points.review, points[edge.lane], layout, edge.side === 'above');
          const runner = runs?.[edge.lane];
          return <g key={edge.lane}>
            <path d={path} markerEnd={`url(#${arrow})`} className={'pl-arc-path' + (edge.dimmed ? ' dimmed' : '')} />
            {!frozen && runner && runner.reviewRound === edge.reviewRound ?
              <ReturnRunner key={runner.reviewRound} path={path} findings={runner.findingCount} /> : null}
          </g>;
        })}
      </svg> : null}
      <ol className={'pl-track' + (single ? '' : ' two')} aria-label="ขั้นตอนการทำงาน"
        style={{ '--pl-columns': columns.length }}>
        {columns.map(group => <li key={group[0].key} className={'pl-col' + (group.length > 1 ? ' work' : '')}>
          {group.map(node => {
            const Icon = icons[node.status];
            const span = node.startedAt ? formatStepSpan(Math.max(0, (node.endedAt ?? (node.status === 'running' && now ? now : node.startedAt)) - node.startedAt)) : '';
            const showSpan = span && (node.endedAt != null || (node.status === 'running' && now));
            return <div key={node.key} data-status={node.status} data-provider={node.providerId || undefined}
              aria-current={node.status === 'running' ? 'step' : undefined}
              className={'pl-node ' + node.status + (node.providerId ? ' by-' + node.providerId : '') + (!frozen && bounce?.has(node.key) ? ' bounce' : '')}>
              <span className="pl-anchor" data-stage={node.key} aria-hidden="true">
                <span key={node.status} className="pl-dot">{Icon ? <Icon size={15} /> : null}</span>
              </span>
              <span className="pl-text">
                <strong>{node.label}</strong>
                <small className="pl-status">{node.statusText}</small>
                {node.provider ? <span className={'pl-provider ' + (node.providerId || '')}>{node.provider}</span> : null}
                {showSpan ? <small className="pl-span">{span}</small> : null}
              </span>
            </div>;
          })}
        </li>)}
      </ol>
    </div>
    {backEdges.length ? <ul className="pl-chips" aria-label="การตีกลับจากรีวิว">
      {backEdges.map(edge => <li key={edge.lane} className={edge.dimmed ? 'dimmed' : ''}>
        <RotateCcw size={13} aria-hidden="true" />
        {(single ? 'ลงมือทำ' : laneNames[edge.lane]) + ' ถูกตีกลับ ' + edge.count + ' ครั้ง' +
          (edge.dimmed ? '' : byKey[edge.lane].status === 'redo' ? ' (รอแก้)' : ' (กำลังแก้)')}
      </li>)}
    </ul> : null}
  </section>;
}
