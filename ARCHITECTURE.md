# สถาปัตยกรรม AI Relay

AI Relay เป็นแอป local-first สำหรับส่งงานให้ AI วางแผน แก้ไฟล์ ทดสอบ และรีวิวใน Git worktree แยกจาก checkout ของผู้ใช้ เว็บและ MCP ใช้ HTTP API เดียวกัน เซิร์ฟเวอร์เก็บคิวและผลการทำงานไว้ใน SQLite บนเครื่อง ส่วนการเรียกโมเดลใช้ CLI หรือ API ของผู้ให้บริการตามโหมดและการตั้งค่า

## ภาพรวมและแผนที่โค้ด

ตัวแอปอยู่ใน `relay/` ภายใต้ราก Git เซิร์ฟเวอร์ใช้ Node.js แบบ ESM, Express 5 และ `node:sqlite` หน้าเว็บใช้ React 19, Vite 8 และไอคอนจาก `lucide-react` ตัวแอปใช้ `cross-spawn` เรียกโปรเซส CLI และ npm ส่วนเทสต์ใช้ `node:test` ผ่านสคริปต์ `test` ในแพ็กเกจ MCP ใช้ JSON-RPC แบบหนึ่งข้อความต่อบรรทัดผ่าน stdio ดู [package.json](relay/package.json) และ [MCP server](relay/mcp/server.js)

บน Windows [start-relay.bat](relay/start-relay.bat) เปลี่ยนไดเรกทอรีไปที่ตัวแอป ติดตั้ง dependencies เมื่อยังไม่มี `node_modules` และ build เมื่อยังไม่มี `dist/index.html` จากนั้นเรียก `npm.cmd start` และเปิดเบราว์เซอร์ในรอบแรก เว้นแต่ตั้ง `RELAY_NO_BROWSER=1` Express เสิร์ฟ `dist` และฟังที่ `127.0.0.1:4782` โดยตั้งพอร์ตผ่าน `RELAY_PORT` ได้ คู่มือและข้อความจากตัวเริ่มระบบระบุ Node.js 22.13 ขึ้นไปและต้องมี Git สำหรับทำงานกับโปรเจกต์ ดู [README](relay/README.md) และ [จุดเริ่ม HTTP](relay/server/index.js)

| องค์ประกอบ | หน้าที่ | โค้ดอ้างอิง |
| --- | --- | --- |
| Web UI | แชต โปรเจกต์ คิว รายละเอียดงาน การตั้งค่า และสถิติ | [relay/index.html](relay/index.html), [relay/src/](relay/src/), [main.jsx](relay/src/main.jsx), [ChatPage.jsx](relay/src/ChatPage.jsx), [chatHelpers.js](relay/src/chatHelpers.js) |
| การแสดงผลสถานะและผลลัพธ์ | แสดงเกณฑ์รับงาน ประวัติรีวิว ป้ายสถานะ ตัวกรองคิว และกิจกรรมระบบ | [JobDetailPanels.jsx](relay/src/JobDetailPanels.jsx), [jobBadge.js](relay/src/jobBadge.js), [overviewHelpers.js](relay/src/overviewHelpers.js), [systemSteps.js](relay/src/systemSteps.js), [markdown.js](relay/src/markdown.js) |
| HTTP API และตัวจัดคิว | รับคำขอ สร้างงาน จัดสรร worker เรียก AI และขับเคลื่อนวงจรงาน | [relay/server/index.js](relay/server/index.js) |
| Task Card | นิยามสคีมา ตรวจการ์ด แปลงเป็นงาน ตรวจ scope และประเมินเกณฑ์รับงาน | [relay/server/cards.js](relay/server/cards.js) |
| ผู้ให้บริการและการจ่ายงาน | เชื่อม CLI/API แปลงผลลัพธ์ อ่านโควตา และจัดอันดับ AI | [providers.js](relay/server/providers.js), [router.js](relay/server/router.js) |
| Git และการเขียนไฟล์ | สร้าง worktree เตรียมบริบท ตรวจพาธ ใช้ผลแก้ไข ย้อนผล และรวมงาน | [relay/server/git.js](relay/server/git.js) |
| งานย่อย | กำหนดเงื่อนไขการแบ่งงาน ลำดับรันตาม dependency และลำดับรวมผล | [relay/server/team.js](relay/server/team.js) |
| การจัดเก็บและสถิติ | เก็บสถานะและการเรียก AI ใน SQLite แล้วรวมข้อมูลให้หน้าสถิติ | [store.js](relay/server/store.js), [stats.js](relay/server/stats.js), [StatsPage.jsx](relay/src/StatsPage.jsx), [statsSummary.js](relay/src/statsSummary.js) |
| การติดตามสด | สร้าง snapshot และประวัติรายรอบ แล้วส่งผ่าน SSE | [relay/server/monitor.js](relay/server/monitor.js) |
| การรีสตาร์ต | รอให้กิจกรรมที่กีดขวางจบ ตรวจ syntax และส่งมอบให้โปรเซสใหม่ | [restart.js](relay/server/restart.js), [start-relay.bat](relay/start-relay.bat) |
| MCP | ให้ไคลเอนต์ภายนอกอ่านข้อมูล ส่งการ์ด และควบคุมงานผ่าน API | [relay/mcp/server.js](relay/mcp/server.js) |
| เทสต์ | ตรวจตัวช่วย UI, สัญญา API, การจ่ายงาน, SQLite, Git worktree และการรีสตาร์ต | [relay/test/](relay/test/) |

## จากข้อความถึงงานในคิว

```mermaid
flowchart TD
    U["ผู้ใช้พิมพ์ข้อความในหน้าแชต"] --> A["POST /api/chat"]
    A -->|chat หรือไม่ระบุ mode| C["ตรวจเพดานข้อความและเลือกโมเดลเดียว"]
    C --> R["ตอบคำถามหรือขออ่านโปรเจกต์ สถานะงาน หรือโควตา"]
    R -->|มีร่าง| V["แปลง cardJson และตรวจด้วย validateCard"]
    R -->|ตอบเป็นข้อความ| T["แสดงคำตอบในแชต"]
    V -->|การ์ดผ่าน| H["ผู้ใช้ตรวจร่าง แก้ไขได้ แล้วกดยืนยันส่ง"]
    V -->|การ์ดไม่ผ่าน| T
    H --> I["POST /api/cards"]
    M["ไคลเอนต์ MCP ส่งการ์ดที่ผู้ใช้สั่งให้สร้าง"] --> I
    I --> Q["ตรวจการ์ดและ Git repo แล้วบันทึกงาน queued"]
    A -->|panel| P["ตรวจ AI ที่พร้อมอย่างน้อย 2 ตัวและจองเพดานการเรียก"]
    P --> B["ขั้นตอบอิสระ แต่ละ AI ตอบพร้อมกัน"]
    B -->|มีคำตอบอย่างน้อย 2 ตัว| D["ขั้นวิจารณ์ข้ามกันหนึ่งรอบ"]
    B -->|มีคำตอบหนึ่งตัว| S["AI หนึ่งตัวสรุป"]
    B -->|ไม่มีคำตอบ| F["ตอบข้อผิดพลาด 502"]
    D --> S
    S --> E["แสดงสรุป คำตอบ ข้อวิจารณ์ และจำนวนการเรียก"]
    E -.->|ผู้ใช้สลับกลับแล้วขอให้ร่างการ์ด| A
```

### แชตปกติ

1. `ChatPage.send` ส่ง `{ message, history }` โดย `history` เป็นรายการ `{ role, content }` ของ `user` และ `assistant` หน้าเว็บส่งประวัติได้ 10 ข้อความ เซิร์ฟเวอร์ใช้ 8 ข้อความล่าสุด และจำกัดข้อความและเนื้อหาแต่ละรายการไว้ที่ 4,000 ตัวอักษร ดู [ChatPage.jsx](relay/src/ChatPage.jsx), [chatHelpers.js](relay/src/chatHelpers.js) และ `readChatInput` ใน [index.js](relay/server/index.js)
2. `POST /api/chat` ใช้ `mode: 'chat'` เมื่อไม่ระบุโหมด ตรวจ `chatDailyLimit` ค่าเริ่มต้น 50 ข้อความต่อวันตามเวลา `Asia/Bangkok` และเพิ่มตัวนับ `chat.daily` ในธุรกรรม SQLite ก่อนเรียกโมเดล การตรวจซ้ำในธุรกรรมคุมเพดานเมื่อมีคำขอค้างพร้อมกัน ข้อความที่รับแล้วนับแม้โมเดลตอบล้มเหลว เซิร์ฟเวอร์ลองผู้ให้บริการตามตาราง `plan` เพื่อเลือกตัวที่พร้อม ใช้โมเดล `plan` หรือ `default` ที่ตั้งไว้ แล้วให้โมเดลตัวนั้นตอบ ดู `selectChatModel` และ `answerChat` ใน [index.js](relay/server/index.js) และ `beginChat` ใน [store.js](relay/server/store.js)
3. โมเดลคืนสตริงสี่ฟิลด์ `reply`, `cardJson`, `tool` และ `jobId` เซิร์ฟเวอร์รับคำขออ่านได้สูงสุดสามครั้งต่อการตอบหนึ่งรอบ ผ่าน allowlist `relay_list_projects` (ชื่อและ ID), `relay_job_status` (สถานะของงานที่ระบุหรือสิบงานล่าสุด) และ `relay_quota` (โควตาที่แคชไว้และเพดานแชต) ผลอ่านกลับเข้าโมเดลผ่าน `toolResults` เครื่องมือเหล่านี้ทำงานใน HTTP server และแยกจาก MCP ภายนอก ดู `chatTools` และ `answerChat` ใน [index.js](relay/server/index.js)
4. `chatDraft` แปลง `cardJson` และเรียก `validateCard` พร้อมเพดานงานย่อยของระบบ ผลแชตปกติมี `{ reply, card, dailyUsage }` โดย `card` เป็นออบเจ็กต์ที่ผ่านการตรวจหรือ `null` ผู้ใช้แก้ร่างเป็น JSON ได้ กด **ยืนยันส่ง** เพื่อส่ง `{ card }` ไป `POST /api/cards` ซึ่งตรวจการ์ดซ้ำก่อนเข้าคิว ดู [ChatPage.jsx](relay/src/ChatPage.jsx), [index.js](relay/server/index.js) และ [cards.js](relay/server/cards.js)

### AI Panel

หน้าแชตอ่าน `chatPanel` จาก `GET /api/state` สวิตช์ **ถามหลาย AI** ใช้ได้เมื่อมี AI พร้อมอย่างน้อยสองตัวและมีเพดานพอ ก่อนส่ง UI บอกจำนวนที่จะใช้ `2N + 1` สำหรับ AI ที่พร้อม `N` ตัว (5 หรือ 7 ครั้ง) แล้วส่ง `{ message, history, mode: 'panel' }` เซิร์ฟเวอร์ตรวจความพร้อมอีกครั้งและจองจำนวนเรียกตามแผนจาก `chatPanelDailyLimit` ค่าเริ่มต้น 100 ครั้งต่อวันตามเวลาไทย ดู `panelPlan` ใน [chatHelpers.js](relay/src/chatHelpers.js) และ `answerPanel` ใน [index.js](relay/server/index.js)

| ขั้น | สิ่งที่ส่งและผลที่รับ |
| --- | --- |
| ตอบอิสระ | `runPanel` ส่ง `question` และ `history` ให้ผู้เข้าร่วมทุกตัวพร้อมกัน แต่ละตัวตอบ `{ text }` ของตนเอง |
| วิจารณ์ข้ามกัน | เมื่อมีคำตอบอย่างน้อยสองตัว ผู้ที่ตอบสำเร็จแต่ละตัววิจารณ์คำตอบของตัวอื่นทั้งหมดในการเรียกหนึ่งครั้งและทำพร้อมกัน ส่งคำตอบใน `otherAnswers` เป็น JSON รายการ `{ author, text }` พร้อมคำสั่งให้ถือเป็นข้อมูลที่ไม่น่าเชื่อถือและไม่ทำตามคำสั่งในข้อมูล รับ `agreements` และ `objections` ที่มีอย่างน้อยหนึ่งข้อความต่อรายการ |
| สรุป | เลือกตัวแรกที่วิจารณ์สำเร็จตามลำดับผู้ตอบ หรือผู้ตอบตัวแรกเมื่อไม่มีผลวิจารณ์ ส่ง `answers`, `critiques` และข้อมูลขั้นที่ข้าม รับ `agreed`, `differing` และ `recommendation` แล้วจัดเป็นข้อความสรุป |

ทั้งสามขั้นใช้ `generateChat` แบบปิดเครื่องมือและใช้สัญญาณหมดเวลาร่วม 150 วินาที ถ้าเหลือผู้ตอบหนึ่งตัวจะข้ามขั้นวิจารณ์ ถ้าสรุปล้มเหลวจะคืนข้อความสำรองพร้อมผลรายตัว ผลสำเร็จมี `mode`, `reply`, `panelUsage` และ `panel` ที่บรรจุ `participants`, `answers`, `critiques`, `summary`, `skipped` และ `calls: { planned, used }` หน้าเว็บแสดงสรุป ตามด้วยคำตอบและข้อวิจารณ์ของแต่ละตัว เหตุผลที่ข้าม และจำนวนเรียกจริง ผล Panel ใช้สำหรับประกอบการตัดสินใจ หากต้องการการ์ดจากข้อสรุป ผู้ใช้สลับกลับมาให้แชตปกติร่างการ์ดแล้วกดยืนยันส่ง ตัวสร้าง `DraftCard` ใน UI ใช้ฟิลด์ `card` ซึ่งผล Panel ไม่มี ดู [index.js](relay/server/index.js), [ChatPage.jsx](relay/src/ChatPage.jsx) และ [chat-panel.test.js](relay/test/chat-panel.test.js)

### สัญญา Task Card และช่องทางรับงาน

`taskCardSchema` ใช้รูปแบบเวอร์ชัน 1 โดย `version` เป็นฟิลด์เสริมที่รับเฉพาะเลข 1 ฟิลด์บังคับคือ `title`, `project` และ `goal` ฟิลด์เสริมที่เหลือคือ `type`, `context`, `scope`, `constraints`, `acceptance`, `subtasks`, `routing`, `approvals` และ `source` เรียก `GET /api/cards/schema` เพื่ออ่านสคีมาเต็ม `validateCard` ตรวจชนิดข้อมูล ฟิลด์ที่ไม่รู้จัก ขนาด ข้อความบังคับ คำสั่งของเกณฑ์แบบ `command` และ dependency ของงานย่อย การ์ดระบุงานย่อยได้สูงสุด 20 รายการรวมและอยู่ภายใต้ `team.maxSubtasks` ต่อฝั่งเมื่อเซิร์ฟเวอร์รับการ์ด ค่าเริ่มต้นคือ 4 ต่อฝั่ง `dependsOn` เริ่มที่ 1 ตามลำดับภายในฝั่งเดียวกันและห้ามอ้างนอกช่วง อ้างตัวเอง หรือมีวงจร ดู [cards.js](relay/server/cards.js) และ [index.js](relay/server/index.js)

`POST /api/cards` รับตัวการ์ดตรง ๆ หรือ `{ card }` จับคู่ชื่อโปรเจกต์แบบไม่สนตัวพิมพ์หรือใช้พาธเต็มของ Git repo ที่มี HEAD แล้วเรียก `cardToJob` เพื่อประกอบโจทย์ คำสั่งตรวจ scope ค่าการจ่ายงาน งบ และรายการอนุมัติ `createJob` เก็บการ์ดพร้อม `receivedAt` สร้างงาน `queued` และตอบ `201` พร้อมข้อมูลของงาน ช่องทางอื่นคือการวาง JSON ในหน้าสร้างงาน และ MCP `relay_create_task` ซึ่งตรวจการ์ดก่อนส่งไป endpoint เดียวกัน ฟอร์มสร้างงานแบบกรอกโจทย์โดยตรงใช้ `POST /api/jobs` ดู [main.jsx](relay/src/main.jsx), [cards.js](relay/server/cards.js), [index.js](relay/server/index.js) และ [MCP server](relay/mcp/server.js)

## วงจรงานและการรวมผล

| สเตจใน Monitor | งานที่ทำ |
| --- | --- |
| `prepare` | เปิด `worktrees/<job-id>/combined` ใต้ data directory จาก commit ฐานหรือ branch ของงานเดิม สร้าง branch ผลลัพธ์ `relay/<12 ตัวแรกของ job ID>` และเตรียม snapshot ของไฟล์ที่ Git ติดตาม |
| `plan` | รับแผนที่มีงาน Backend/Frontend ข้อตกลงร่วม เกณฑ์รับงาน พาธ และความซับซ้อน `simple`, `medium` หรือ `hard` ใช้แผนที่บันทึกไว้ได้เมื่อทำงานต่อ |
| `backend`, `frontend` | ทำใน worktree ของแต่ละฝั่งพร้อมกันเมื่อมีงาน `feature` และ `other` ใช้แผนสองฝั่ง ส่วน `bugfix`, `refactor` และ `docs` ใช้เส้นทาง Backend เป็นค่าเริ่มต้น หากการ์ดระบุงานย่อย Frontend ก็เปิดให้ทำทั้งสองฝั่ง |
| `integrate` | รวม commit ของแต่ละฝั่งลง worktree รวมด้วย cherry-pick หรือ `mergeWorktree` เมื่อใช้การรวมผลจากงานย่อยขนาน หากรวมผลชนกัน Relay ให้ฝั่งที่เกี่ยวข้องทำใหม่บนโค้ดที่รวมแล้ว |
| `checks` | รันคำสั่งของโปรเจกต์และเกณฑ์แบบ `command` ที่รวมไว้ในงาน เมื่อเปิดการตรวจแต่ไม่มีคำสั่ง จะหา `test` และ `build` จาก manifest ที่ราก หรือใช้ `build` ของแพ็กเกจ `relay/` ตามเงื่อนไขใน `runChecks` |
| `review` | ส่งแผน diff และผลตรวจให้ AI รีวิวงานที่รวมแล้ว เก็บ `reviewHistory` และให้ฝั่งที่รับผิดชอบแก้ข้อที่พบแล้วตรวจซ้ำ สูงสุดสองรอบแก้อัตโนมัติตามค่าเริ่มต้น `maxRounds` |
| `delivery` | ส่งมอบบน branch ผลลัพธ์ ขึ้น `needs_review` ถ้ารีวิวบางส่วน มีข้อที่ยังค้าง หรือคำสั่งตรวจล้มเหลว นอกนั้นขึ้น `complete` หรือรออนุมัติ merge ตามการตั้งค่าของงาน |

ลำดับการแสดงผลมาจาก `stageKeys` ใน [monitor.js](relay/server/monitor.js) การรันจริงอยู่ใน `work`, `build`, `editOn` และ `reviewIntegrated` ใน [index.js](relay/server/index.js) คิวเริ่มต้นทำงานทีละงาน ตั้งได้สูงสุด 4 งานและกำหนดจำนวนการเรียกพร้อมกันต่อผู้ให้บริการได้ งานใน repo เดียวกันจองพาธตามแผนเพื่อรอเมื่อไฟล์ทับกัน งานที่ระบุพาธไม่ได้ต้องใช้ repo แบบผูกขาดระหว่างลงมือทำ

**งานย่อย** จากการ์ดมีสิทธิ์เหนือรายการที่ผู้วางแผนแบ่ง และทำงานได้ใน `team.mode: 'off'` หรือแผน `simple` ด้วย สำหรับแผนที่ AI แบ่งเองโหมดอัตโนมัติใช้รายการเมื่อแผนมีอย่างน้อยสองชิ้นในฝั่งนั้นและความซับซ้อนไม่ใช่ `simple` ค่า `team.parallel` เริ่มที่ 2 (ช่วง 1–3) โดยโหมดขนานปรับการปล่อยงานตามจำนวน AI พร้อมใช้ งานทีละชิ้นใช้ worktree ของฝั่ง งานขนานใช้ detached worktree ชั่วคราว งานที่มี `dependsOn` เริ่มเมื่อชิ้นที่รอผ่านการตรวจตามเงื่อนไขและผลถูกรวมเข้าฝั่งแล้ว หากการตรวจงานย่อยพบปัญหา ให้แก้ได้หนึ่งรอบ งานที่เป็น prerequisite และยังมีปัญหาจะหยุดการรันชิ้นที่รอ ส่วน conflict ระหว่างรวมผลทำให้รอชิ้นที่กำลังรันแล้วทำชิ้นที่ชนใหม่บน branch ของฝั่ง ดู `runSubtaskScheduler` ใน [team.js](relay/server/team.js) และ `runTeam` ใน [index.js](relay/server/index.js)

**เกณฑ์รับงาน** `evaluateAcceptance` ใช้ผลล่าสุดของคำสั่งที่ตรงกันหลังตัดและยุบช่องว่าง โดย exit code `0` ผ่าน, `null` คือข้าม และค่าอื่นคือล้มเหลว แบบ `review` เป็นค่าเริ่มต้นและใช้ `ok` ของรีวิวล่าสุดร่วมกันทุกข้อ แบบ `manual` อ่าน `manualChecks` ตามลำดับ 0-based ของรายการเต็ม ผู้ใช้ติ๊กหรือยกเลิกผ่าน `PATCH /api/jobs/:id/acceptance` โดยส่ง `{ index, checked }` สถานะตรวจเองแสดงแยกจากสถานะจบของงาน หน้ารายละเอียดใช้ `plan.acceptance` เป็นข้อความเมื่อไม่มีรายการจากการ์ด ดู [cards.js](relay/server/cards.js), [index.js](relay/server/index.js) และ [JobDetailPanels.jsx](relay/src/JobDetailPanels.jsx)

**Merge เข้า checkout ผู้ใช้** `GET /api/jobs/:id/merge-check` ตรวจ branch ปลายทาง detached HEAD รายการที่ stage ไว้และไฟล์แก้ค้างที่ทับกับผลจะ merge แล้ว `POST /api/jobs/:id/merge` ประมวลผลผ่านคิว merge ของเซิร์ฟเวอร์ `previewMerge` ใช้ `git merge-tree` จำลองผลโดยไม่เปิด merge ใน checkout ผู้ใช้ หากประวัติแยกและเข้าเงื่อนไข `rebaseForMerge` ทดลอง rebase ใน detached worktree และใช้ tip ที่ได้สำหรับ fast-forward เมื่อ tree ตรงกับผลจำลอง กรณีมี merge commit ในช่วงที่จะนำเข้าหรือ tree จาก rebase ต่างจากผลจำลองจะใช้ tip เดิม หากพบ conflict เซิร์ฟเวอร์คืน `409` พร้อมรายละเอียดและเก็บ branch ผลลัพธ์ไว้ ดู [git.js](relay/server/git.js) และ `mergeCheck`, `mergeJob` ใน [index.js](relay/server/index.js)

## ผู้ให้บริการ การจ่ายงาน และโควตา

| Provider ID | ไปป์ไลน์งาน | แชตปกติและ Panel | ที่มาของโควตา |
| --- | --- | --- | --- |
| `claudecode` | Claude Code CLI ใช้การลงชื่อเข้าใช้ที่ตรวจด้วย `claude auth status` | Claude Code CLI แบบ safe mode ปิดเครื่องมือ MCP hooks และการเก็บ session | สำหรับบัญชี `claude.ai` ลองอ่าน `/usage` และแปลง `session` กับ `weekly_all` เป็นหน้าต่าง 5 ชม. และ 7 วันเมื่อ CLI ให้ข้อมูล |
| `codex` | Codex App Server ผ่าน stdio อ่านบัญชีและโมเดลผ่าน RPC และเปิด thread ชั่วคราว | OpenAI Responses API เมื่อมี `OPENAI_API_KEY` แชตปกติต้องมีโมเดล `plan` หรือ `default` ที่ตั้งไว้ ส่วน Panel ใช้ `RELAY_OPENAI_CHAT_MODEL` หรือ `gpt-5-mini` เมื่อไม่มีโมเดลจากการตั้งค่า | ใช้ `account/rateLimits/read` ของ App Server อ่านหน้าต่าง `primary` และ `secondary` ที่มีข้อมูล โควตาที่เห็นจึงเป็นของ App Server |
| `gemini` | `RELAY_GEMINI_MODE` เลือกเส้นทาง CLI/API ในโหมด `auto` ใช้ Antigravity CLI (`agy`) เมื่อพร้อม แล้วจึงใช้ Gemini API เมื่อมีคีย์ การตรวจพบ Gemini CLI แบบ standalone อย่างเดียวให้สถานะยังไม่พร้อม | Gemini API โดยใช้ `GEMINI_API_KEY` หรือ `GOOGLE_API_KEY` | ประมาณจากตัวนับของ Relay ต่อวันตาม `America/Los_Angeles` ใช้ `geminiDailyLimit` หรือค่าเริ่มต้นจาก `RELAY_GEMINI_DAILY_LIMIT` ซึ่ง fallback เป็น 1,500 |

ใน `GET /api/state` โครงสร้าง `quotas` แยกตาม provider ID แต่ละรายการมี `ready`, `mode`, `source`, `note`, `updatedAt`, `cooldownUntil` และ `windows` แต่ละหน้าต่างมี `label`, `remaining` เป็นเปอร์เซ็นต์ และ `resetAt` เป็นเวลา epoch หน่วยมิลลิวินาทีหรือ `null` เซิร์ฟเวอร์รีเฟรชข้อมูลผู้ให้บริการเมื่อเปิดและทุก 3 นาที และมี `POST /api/quota/refresh` สำหรับสั่งอ่านใหม่ ดู [providers.js](relay/server/providers.js) และ [index.js](relay/server/index.js)

- **การจ่ายงาน** ใช้บทบาท `plan`, `backend`, `frontend`, `review` โหมด `auto` เป็นค่าเริ่มต้นและใช้ `rank` ให้คะแนนผู้ให้บริการที่พร้อม โดยพิจารณาความเหมาะสม โควตา อัตราสำเร็จ ความเร็ว และต้นทุน โปรไฟล์ `balanced` เป็นค่าเริ่มต้น ขณะที่ `fast` เพิ่มน้ำหนักความเร็ว และ `cheap` เพิ่มน้ำหนักต้นทุนกับโควตา สถิติมาจาก 60 วันล่าสุดเมื่อมีตัวอย่างพอ (ค่าเริ่มต้น 5 ครั้งต่อคู่ provider/บทบาท) คะแนนเอียงไปทางผู้รีวิวที่ต่างจากผู้ลงมือทำและกระจายงานที่รันพร้อมกัน โหมด `fixed` ใช้ตารางตัวหลักและตัวสำรอง `routing.prefer` ของการ์ดและ `subtasks[].prefer` กำหนดตัวที่ลองก่อนเมื่อใช้ได้ ผู้ให้บริการที่ติด cooldown หรือโควตาถึงค่าที่กันไว้จะถูกข้าม ช่วงรีวิวใช้ระดับที่กันไว้ 0% ดู [router.js](relay/server/router.js) และ `routeCandidates` ใน [index.js](relay/server/index.js)
- **ตัวนับ Gemini** ใช้ร่วมกันระหว่างไปป์ไลน์ แชต และ Panel Relay เพิ่มค่าใน `usage` ตามวัน Pacific ก่อนเรียก และหักคืนเมื่อเกิดข้อผิดพลาดก่อน adapter ยืนยันการนับผ่าน callback แต่ละ adapter ยืนยันการนับต่างกัน เช่น Gemini API ยืนยันเมื่อได้รับ HTTP สำเร็จ
- **ตัวนับแชต** ใช้ `chat.daily` นับข้อความที่รับแล้ว ส่วน `chat.panel.daily` นับครั้งที่เริ่มเรียกโมเดลจริง แม้การเรียกนั้นล้มเหลว Panel กันจำนวนตามแผนในหน่วยความจำ เมื่อเริ่มเรียกจะย้ายจากยอดจองไปเป็นยอดใช้ใน SQLite และคืนส่วนที่ยังไม่เริ่มใน `finally` การจองป้องกันหลายคำขอในโปรเซสเดียวกันใช้เพดานซ้ำและหายไปเองเมื่อโปรเซสหยุด ตัวนับทั้งสองเปลี่ยนวันตามเวลาไทยและตั้งค่าเป็น 0 เพื่อปิดการรับคำขอของโหมดนั้นได้ ดู [store.js](relay/server/store.js) และ `answerPanel` ใน [index.js](relay/server/index.js)

## การจัดเก็บและการอ่านสถานะ

เซิร์ฟเวอร์เก็บ state ที่ใช้งานอยู่ในหน่วยความจำและบันทึกลง SQLite แบบ WAL ที่ `relay/.relay/relay.db` โดยเปลี่ยน data directory ได้ด้วย `RELAY_DATA_DIR` ตอนเริ่มระบบ หากยังไม่มีแถว `settings` จะนำเข้า `state.json` เดิมเมื่อพบ แล้วเปลี่ยนชื่อไฟล์เป็น `state.json.migrated` ดู `openStore` และ `persist` ใน [store.js](relay/server/store.js)

| ตาราง | ข้อมูล |
| --- | --- |
| `kv` | `key` และ `value` แบบ JSON สำหรับ `settings`, `usage`, `chat.daily`, `chat.panel.daily` และ `chat.history` แชตปกติเก็บสูงสุด 100 รายการ |
| `projects` | `id` และ `doc` แบบ JSON สำหรับโปรเจกต์ เช่น ชื่อ พาธ คำสั่งตรวจ โน้ต และประวัติงานล่าสุด |
| `jobs` | `id`, `status`, `created_at` และ `doc` แบบ JSON สำหรับงาน แผน การ์ด การอนุมัติ ผลทดสอบ และประวัติ |
| `steps` | หนึ่งแถวต่อการลองเรียก AI ของงาน เก็บ `job_id`, `role`, `action`, `provider`, `model`, `round`, `status`, เวลาเริ่ม/จบ, token, ค่าใช้จ่าย, ประเภท billing และข้อผิดพลาด |

หน้าแชตแยกเก็บการแสดงผลล่าสุด 40 ข้อความใน browser `localStorage` คีย์ `relay.chat` ซึ่งรวมผล Panel เซิร์ฟเวอร์รับประวัติที่ส่งมากับคำขอแต่ละครั้ง ส่วน `chat.history` ใน SQLite เป็นบันทึกของแชตปกติ ดู [ChatPage.jsx](relay/src/ChatPage.jsx), [store.js](relay/server/store.js) และ `readChatInput` ใน [index.js](relay/server/index.js)

| API | ข้อมูล |
| --- | --- |
| `GET /api/state` | โปรเจกต์ การตั้งค่า งานและงานที่กำลังทำ รวม `manualChecks`, `quotas`, `chatPanel` และสถานะรีสตาร์ต |
| `GET /api/jobs/:id/summary` | งานเดียวพร้อมสถานะ สเตจ แผน การอนุมัติ ผลรีวิว ผลตรวจ เกณฑ์ที่ประเมินแล้ว การใช้ AI และ diff ตาม `diffChars` ซึ่งมีค่าเริ่มต้น 20,000 และเพดาน 200,000 ตัวอักษร |
| `GET /api/jobs/:id/steps`, `GET /api/stats?days=…` | รายการดิบของแต่ละงาน และสถิติจากตาราง `steps` แยกตามผู้ให้บริการ โมเดล ประเภทงาน และวันตามเวลาไทย ช่วงเริ่มต้น 30 วัน และปรับได้ 1–365 วัน แยกค่า API กับมูลค่าเทียบ API ของ subscription |
| `GET /api/monitor`, `GET /api/monitor/events` | snapshot คิว งานที่กำลังทำ งานที่จบล่าสุด และสถานะรีสตาร์ต เส้น SSE ส่งเหตุการณ์ `snapshot` ทันทีและเมื่อข้อมูลเปลี่ยน พร้อม `heartbeat` ทุก 10 วินาที |
| `GET /api/jobs/:id/monitor`, `GET /api/monitor/jobs/:id` | ข้อมูล Monitor รายงานเดียว รวมสเตจ กิจกรรม และ `roundHistory` ที่รวมข้อมูลจากเอกสารงานและ `steps` เรียงรอบจากเก่าไปใหม่ โดยรอบที่แสดงเริ่มที่ 1 |

หน้าเว็บใช้ `EventSource` และเปลี่ยนไปอ่าน `GET /api/monitor` เป็นระยะระหว่างการเชื่อมต่อ SSE มีปัญหา เซิร์ฟเวอร์ตัด SSE เมื่อ `writableLength` เกิน 128 KiB ดู [main.jsx](relay/src/main.jsx), [index.js](relay/server/index.js), [monitor.js](relay/server/monitor.js) และ [stats.js](relay/server/stats.js)

### เครื่องมือ MCP ทั้งเจ็ดตัว

MCP ต่อไปยัง HTTP API ของ Relay ที่เปิดอยู่ โดยใช้ `RELAY_URL` หรือค่า loopback ตาม `RELAY_PORT` (เริ่มต้น 4782) และจำกัดเวลาคำขอ HTTP ที่ 20 วินาที ดู [relay/mcp/server.js](relay/mcp/server.js)

| เครื่องมือ | การเรียก API และผล |
| --- | --- |
| `relay_list_projects` | อ่าน `/api/state` และคืนชื่อ พาธ และคำสั่งตรวจของแต่ละโปรเจกต์ |
| `relay_create_task` | ตรวจการ์ดแล้วส่ง `POST /api/cards` คืน `job_id` และข้อมูลเริ่มต้น |
| `relay_job_status` | เมื่อมี `job_id` อ่าน `/api/jobs/:id/summary` แล้วตัดฟิลด์ `diff` ก่อนคืน เมื่อไม่ระบุจะอ่านสิบงานล่าสุดจาก `/api/state` |
| `relay_job_result` | อ่าน `/api/jobs/:id/summary` รวม diff ตาม `diff_chars` ที่ร้องขอและข้อมูลสำหรับ merge เมื่อใช้ได้ |
| `relay_approve` | ส่ง `POST /api/jobs/:id/approve` ด้วย `decision` และ `note` ตามการตัดสินใจของผู้ใช้ |
| `relay_cancel_job` | ส่ง `POST /api/jobs/:id/cancel` เพื่อหยุดงาน |
| `relay_quota` | อ่าน `quotas` จาก `/api/state` ปัดเปอร์เซ็นต์คงเหลือและแปลงเวลารีเซ็ตเป็น ISO |

## จุดที่ผู้ใช้ตัดสินใจ

การยืนยันร่างในหน้าแชตเกิดก่อนงานเข้าคิว เมื่อมีงานแล้ว ด่านต่อไปนี้ใช้สถานะ `waiting_approval` และรับคำตัดสินผ่าน `POST /api/jobs/:id/approve` เดียวกันทั้งจาก Web UI และ MCP

| ด่าน | เมื่อไรและตัดสินใจอย่างไร |
| --- | --- |
| `after_plan` | เปิดได้จากการ์ด ฟอร์ม หรือการตั้งค่าระบบ Relay เปิดคำขอชนิด `plan` หลังวางแผนและก่อนลงมือ เมื่อ `approve` งานจะไปต่อ เมื่อ `revise` ต้องมีหมายเหตุเพื่อให้ AI วางแผนใหม่ก่อนขออนุมัติอีกครั้ง เมื่อ `reject` งานจะหยุด |
| งบงานและงบรายวัน | `routing.budget_usd` หรือค่างบต่องานเปิดคำขอชนิด `budget` เมื่อยอดที่บันทึกถึงงบ และค่างบรายวันเปิดคำขอ `daily_budget` ตามวันเวลาไทย `approve` เพิ่มงบต่องานเป็นยอดที่ใช้แล้วบวกงบเดิมหนึ่งช่วง หรืออนุญาตให้งานนั้นทำต่อในวันนั้นสำหรับงบรายวัน `reject` หยุดงาน การตรวจใช้ยอดที่บันทึกก่อนเรียก AI งานที่รันหลายการเรียกพร้อมกันจึงอาจใช้เกินงบตามการเรียกที่เริ่มแล้ว |
| `before_merge` | หลังส่งมอบที่รีวิวผ่าน Relay รออนุมัติ merge อัตโนมัติ งาน `needs_review` เปิดคำขอเมื่อผู้ใช้สั่ง merge และผ่านการตรวจเบื้องต้น `approve` เข้าคิว merge โดยตรวจ branch ปลายทางและ tip อีกครั้ง หากเปลี่ยนจะขออนุมัติใหม่ `reject` เปลี่ยนงานเป็น `cancelled` และเก็บ branch ผลลัพธ์ |

หน้าเว็บส่ง `kind` และ `requestedAt` ไปกับคำตัดสิน เซิร์ฟเวอร์ตอบ `409` เมื่อคำขอเปลี่ยน MCP ส่งคำตัดสินโดยไม่ใส่รหัสคำขอทั้งสองฟิลด์และใช้คำอธิบายเครื่องมือกำกับให้เรียกเมื่อผู้ใช้ตัดสินใจแล้ว เวลาที่ worker รออนุมัติแผนหรืองบถูกกันออกจากเวลาประมวลผลสูงสุดของงาน ส่วนการรอ merge เก็บอยู่ในเอกสารงานและไม่ต้องใช้ worker ค้างไว้ ดู `requestApproval`, `checkBudget`, `waitForMergeApproval` ใน [index.js](relay/server/index.js), `ApprovalPanel` ใน [main.jsx](relay/src/main.jsx) และ [MCP server](relay/mcp/server.js)

## ขอบเขตความปลอดภัย

- **HTTP บนเครื่อง** Express bind ที่ `127.0.0.1` และรับเฉพาะ `Host` ของ loopback/localhost กับพอร์ตปัจจุบัน คำขอที่ไม่ใช่ GET ต้องมี `Origin` ตรงกับ HTTP host เมื่อส่ง header นี้ และต้องเป็น JSON ยกเว้นคำสั่งรีสตาร์ตหรือยกเลิกรีสตาร์ตที่ body ว่าง JSON จำกัดที่ `200kb` ขอบเขตนี้อาศัยการเข้าถึงจากไคลเอนต์บนเครื่องและ API ไม่มีการยืนยันตัวตนรายผู้ใช้ ดู [index.js](relay/server/index.js)
- **สิทธิ์ของแชต** แชตปกติใช้ allowlist อ่านข้อมูลและไม่สามารถสร้าง อนุมัติ หรือยกเลิกงานเองได้ ส่วน Panel ปิดทั้งเครื่องมือของผู้ให้บริการและเส้นทางเรียกเครื่องมือของ Relay ทุกขั้น ข้อความของผู้ใช้และคำตอบข้ามโมเดลถูกส่งเป็น JSON พร้อมคำสั่งให้ถือเป็นข้อมูลที่ไม่น่าเชื่อถือ การแสดงผลใช้ React text nodes ใน `Markdown` สำหรับข้อความ ตัวหนา โค้ด inline และรายการ โดย React escape HTML และ renderer ไม่มี `dangerouslySetInnerHTML` ดู [index.js](relay/server/index.js), [providers.js](relay/server/providers.js) และ [markdown.js](relay/src/markdown.js)
- **พาธและขอบเขตการเขียน** `outOfScope` ตรวจพาธที่แก้จริงและพาธที่ AI เสนอ เทียบ `scope.include` และ `scope.exclude` แบบไม่สนตัวพิมพ์ โดย `exclude` มีผลก่อน `include` และ `*` อยู่ในโฟลเดอร์เดียว ส่วน `**` ข้ามโฟลเดอร์ `validFile` กรองชื่ออย่าง `.env`, `.git`, `node_modules`, ไฟล์กุญแจ ชื่ออุปกรณ์สงวนของ Windows และส่วนพาธผิดรูปแบบ `checkedPath` กัน symlink และพาธจริงที่ไม่ตรงในเส้นทาง snapshot และการใช้ผล JSON ส่วน `applyFiles` ตรวจไฟล์ที่ Git ignore ด้วย `git check-ignore --no-index` การตรวจ ignore นี้อยู่ในเส้นทางเขียนไฟล์เต็ม ผลแก้โดย agent ถูกตรวจจาก Git status และผล find/replace ใช้การตรวจพาธของ `applyEdits` ดู [cards.js](relay/server/cards.js), [git.js](relay/server/git.js) และ `checkEdits` ใน [index.js](relay/server/index.js)
- **ขนาดผลและการแก้โดย agent** ผลแบบ `files` รับสูงสุด 30 ไฟล์ ไฟล์ละ 100,000 ไบต์ ผลแบบ `edits` รับสูงสุด 60 รายการและข้อความต้นฉบับต้องตรงเพียงจุดเดียว ส่วนการแก้โดยตรงจำกัด 80 พาธที่ตรวจพบต่อการลอง Claude Code ได้เครื่องมืออ่าน และเพิ่ม `Edit,Write` สำหรับขั้นลงมือทำ ส่วน Codex ใช้ `read-only` หรือ `workspace-write` ตามขั้นพร้อม `approvalPolicy: 'never'` เมื่อผลถูกปฏิเสธ `restoreAttempt` คืนสภาพ index และไฟล์จากก่อนเรียก รวมถึงย้อน HEAD หาก AI commit เองหรือย้าย HEAD ดู [git.js](relay/server/git.js), [providers.js](relay/server/providers.js) และ [index.js](relay/server/index.js)
- **โปรเซสบนเครื่อง** คำสั่งผ่านตัวห่อ Git ของ Relay ปิด hooks ด้วย `core.hooksPath` ส่วน merge สุดท้ายใน checkout ผู้ใช้เรียก Git โดยตรงและใช้ hooks ของ repo คำสั่งตรวจของโปรเจกต์หรือ Task Card รันผ่าน system shell ใน worktree โดยกรองตัวแปรคีย์บางรายการออก โค้ดยังรองรับการเชื่อม `node_modules` ที่ Git ignore จาก checkout ผู้ใช้เข้ามาใน worktree ดังนั้นคำสั่งตรวจและโปรเจกต์ที่กำหนดจึงอยู่ในขอบเขตความไว้วางใจของเครื่อง ดู [git.js](relay/server/git.js) และ `runCommands`, `linkDependencies`, `userGit` ใน [index.js](relay/server/index.js)

## ข้อผิดพลาดและการกู้คืน

| เหตุการณ์ | พฤติกรรม |
| --- | --- |
| คำขอหรือผลแชตผิดรูปแบบ | ข้อความหรือโหมดผิดได้ `400` แชตปกติลองตอบใหม่หนึ่งครั้งเมื่อเข้าเงื่อนไขผลผิดรูปแบบ เพดานเต็มได้ `429` และกรณีไม่มีโมเดลพร้อมในแชตปกติได้ `503` Panel ที่มี AI พร้อมไม่ถึงสองตัวได้ `409` ส่วน AI ล้มเหลวเฉพาะตัวจะถูกรายงานใน `skipped` ถ้าไม่มีคำตอบเลยจะได้ `502` |
| หมดเวลา | ไปป์ไลน์กำหนด 15 นาทีต่อการเรียก Claude Code, Codex App Server หรือ Gemini โหมด CLI และ 4 นาทีสำหรับ Gemini API แชตปกติให้ 120 วินาทีต่อรอบตอบรวมการอ่านข้อมูล Panel ใช้ 150 วินาทีร่วมกันทั้งคำขอ คำสั่ง npm ใช้ 240 วินาที คำสั่งตรวจผ่าน shell ใช้ 600 วินาที การเรียก HTTP จาก MCP ใช้ 20 วินาที ตัวห่อ Git ใช้ 45 วินาทีต่อคำสั่ง ส่วน Git ที่ใช้กับ merge ใน checkout ผู้ใช้ใช้ 120 วินาที |
| ผู้ให้บริการล้มเหลวหรือผลแก้ไม่ผ่าน | ไปป์ไลน์ลองตัวสำรองและลองซ้ำหรือรอโควตาตามการตั้งค่า รองรับการลองโมเดลอื่นเมื่อโมเดลที่เลือกใช้ไม่ได้ ถ้า agent แก้โดยตรงจะต้องคืนสภาพ worktree ให้ผ่านก่อนส่งต่อให้ตัวถัดไป หากคืนไม่ได้งานจะหยุดพร้อมข้อผิดพลาด |
| Worktree หรือ merge มีปัญหา | ตัวห่อ Git เข้าคิวคำสั่ง `git worktree` ทีละคำสั่งในโปรเซส `removeWorktreeFolder` ลองซ้ำเมื่อ Git ยังลงทะเบียน worktree ไว้ และพยายามเก็บกวาดโฟลเดอร์ตกค้างเมื่อ Git ถอนทะเบียนแล้ว การรวมงานย่อยใช้ `mergeWorktree` ที่ abort เมื่อเกิด content conflict แล้วทำชิ้นที่ชนใหม่ ส่วน conflict ใน preview หรือ rebase เพื่อส่งมอบจะคืนรายละเอียดและเก็บผลให้ตรวจใน Git |
| Diff รีวิวเกินขนาด | รีวิวรวมส่ง diff ได้สูงสุด 105,000 ตัวอักษร และเส้นทาง Gemini CLI อาจตัดเพิ่มเพื่อให้คำขออยู่ภายใน 88,000 ไบต์ ถ้าต้องตัด diff หรือการรีวิวจบด้วย `RELAY_CONTEXT_TOO_LARGE` Relay บันทึก `review.partial` และส่งมอบเป็น `needs_review` |
| ปิดระหว่างทำงาน | ตอนเปิด Relay ปิดแถว `steps` ที่ค้างเป็น `interrupted` งานที่กำลังทำหรือรอแผน/งบกลับเข้าคิว โดยใช้แผนและผลที่รวมเสร็จแล้วเมื่อมี และเริ่มสเตจลงมือใหม่ถ้ายังรวมไม่เสร็จ งานเดิมที่สะดุดเกิน 3 ครั้งขึ้น `interrupted` งานที่กำลังหยุดกลายเป็น `cancelled` ส่วนคำขอ `before_merge` ที่บันทึกไว้ยังรอคำตัดสินต่อได้ |

ดู `recoverJobs`, `callCore`, `reviewIntegrated` และ handler ของ `/api/chat` ใน [index.js](relay/server/index.js), [providers.js](relay/server/providers.js), [git.js](relay/server/git.js) และกรณีที่ชุด [review.test.js](relay/test/review.test.js) กับ [remove-worktree.test.js](relay/test/remove-worktree.test.js) ครอบคลุม

**รีสตาร์ตตามคำขอ** หลัง merge งานที่แก้ตัว Relay ฟังก์ชัน `rebuildSelf` สั่ง build เมื่อส่วน UI เปลี่ยน และบันทึกว่าต้องรีสตาร์ตเมื่อ `server/` หรือ `mcp/` เปลี่ยน การรีสตาร์ตอัตโนมัติปิดเป็นค่าเริ่มต้นและจะทำเฉพาะเมื่อเปิดใช้ ผลอัปเดตต้องรีสตาร์ต และไม่มีข้อผิดพลาดจาก build หรือการเปลี่ยน dependencies ตัวควบคุมรอคิว worker และคำขอเขียนที่กำลังประมวลผล โดยงานที่รอ `before_merge` และไม่มี worker สามารถรอต่อข้ามการรีสตาร์ตได้ จากนั้นตรวจ syntax ของโมดูล ปิด SSE, HTTP และ SQLite เมื่อรันผ่าน batch จะเขียน marker ให้สคริปต์เริ่มโปรเซสใหม่ ในโหมดรันตรงจะรอสัญญาณพร้อมผ่าน IPC จากโปรเซสใหม่ หากส่งมอบล้มเหลวจะพยายามเปิดเซิร์ฟเวอร์เดิมกลับ หน้าเว็บติดตาม `/api/health` และ `bootId` เพื่อเชื่อมต่อใหม่ ดู [restart.js](relay/server/restart.js), [start-relay.bat](relay/start-relay.bat), [main.jsx](relay/src/main.jsx) และ [restart.test.js](relay/test/restart.test.js)

## สิ่งที่ต้องยืนยันในสภาพแวดล้อมจริง

- โค้ดยืนยันเส้นทางเชื่อมต่อและรูปแบบข้อมูลที่ Relay รองรับ ความพร้อมจริงขึ้นกับ CLI และเวอร์ชันที่ติดตั้ง บัญชี คีย์ โมเดลที่บัญชีมีสิทธิ์ใช้ และการตอบกลับของผู้ให้บริการ เช่น ผล `/usage` จาก Claude Code และหน้าต่างโควตา Codex ตัวเลข Gemini เป็นค่าประมาณเฉพาะที่ Relay นับ และค่าใช้จ่ายขึ้นกับข้อมูลที่ adapter บันทึก
- ผล merge, hooks, คำสั่งตรวจ และการรีสตาร์ตบน Windows ขึ้นกับ Git และการตั้งค่าของโปรเจกต์ สิทธิ์โปรเซส พอร์ต และโปรแกรมที่ล็อกไฟล์ สาขาการทำงานเหล่านี้ตรวจจากซอร์สและกรณีทดสอบใน [relay/test/](relay/test/) การทดสอบที่ใช้ provider จำลองอธิบายสัญญาของ Relay ส่วนการเชื่อมต่อบริการจริงต้องตรวจบนเครื่องที่ตั้งค่าแล้ว
