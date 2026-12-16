import React from 'react';
import { ProviderCard } from './AppLayout.jsx';
import { providers } from './appHelpers.js';
import { bestProvider } from './overviewHelpers.js';

export default function QuotaPage({ data, reserve }) {
  const best = bestProvider(data?.quotas, Object.keys(providers));
  return <>
    {best ? <p className="quota-tip" role="status">แนะนำ: ใช้ {providers[best.id].name} ตอนนี้ เหลือโควตามากที่สุด ({Math.round(best.remaining)}%)</p>
      : data ? <p className="quota-tip" role="status">ยังไม่มี AI ที่พร้อมใช้พร้อมข้อมูลโควตา</p> : null}
    <div className="providers">{Object.keys(providers).map(id => <ProviderCard id={id} key={id} info={data?.quotas[id]} detailed={true} reserve={reserve[id] ?? 0} />)}</div>
  </>;
}
