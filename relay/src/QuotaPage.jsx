import React from 'react';
import { ProviderCard, ProviderIcon } from './AppLayout.jsx';
import { providers } from './appHelpers.js';
import { bestProvider } from './overviewHelpers.js';

export default function QuotaPage({ data, reserve }) {
  const best = bestProvider(data?.quotas, Object.keys(providers));
  return <div className="quota-page">
    {best ? <div className="quota-tip" role="status">
      <ProviderIcon id={best.id} size={18} />
      <span><strong>แนะนำตอนนี้:</strong> ใช้ {providers[best.id].name} เหลือโควตามากที่สุด ({Math.round(best.remaining)}%)</span>
    </div>
      : data ? <p className="quota-tip empty-tip" role="status">ยังไม่มี AI ที่พร้อมใช้พร้อมข้อมูลโควตา</p> : null}
    <div className="providers">{Object.keys(providers).map(id => <ProviderCard id={id} key={id} info={data?.quotas[id]} detailed={true} reserve={reserve[id] ?? 0} />)}</div>
  </div>;
}
