# สถาปัตยกรรม AI Relay

AI Relay เป็นแอป local-first สำหรับส่งงานให้ AI สูงสุด 4 ตัว (`Claude Code`, `Codex`, `Gemini`, `Antigravity`) วางแผน แก้ไฟล์ ทดสอบ และรีวิวใน Git worktree แยกจาก checkout ของผู้ใช้ เว็บและ MCP ใช้ HTTP API เดียวกัน เซิร์ฟเวอร์เก็บคิว สถานะ บทสนทนา และสถิติการเรียก AI ไว้ใน SQLite บนเครื่อง ส่วนการเรียกโมเดลใช้ CLI หรือ API ของผู้ให้บริการตามโหมดและการตั้งค่า

## ภาพรวมและแผนที่โค้ด

ตัวแอปอยู่ใน `relay/` ภายใต้ราก Git เซิร์ฟเวอร์ใช้ Node.js แบบ ESM, Express 5 และ `node:sqlite` หน้าเว็บใช้ React 19, Vite 8 และไอคอนจาก `lucide-react` ตัวแอปใช้ `cross-spawn` เรียกโปรเซส CLI และ npm ส่วนเทสต์ใช้ `node:test` ผ่านสคริปต์ `test` ในแพ็กเกจ MCP ใช้ JSON-RPC แบบหนึ่งข้อความต่อบรรทัดผ่าน stdio ดู [package.json](relay/package.json) และ [MCP server](relay/mcp/server.js)

บน Windows [start-relay.bat](relay/start-relay.bat) เปลี่ยนไดเรกทอรีไปที่ตัวแอป ติดตั้ง dependencies เมื่อยังไม่มี `node_modules` และ build เมื่อยังไม่มี `dist/index.html` จากนั้นเรียก `npm.cmd start` และเปิดเบราว์เซอร์ในรอบแรก เว้นแต่ตั้ง `RELAY_NO_BROWSER=1` Express เสิร์ฟ `dist` และฟังที่ `127.0.0.1:4782` โดยตั้งพอร์ตผ่าน `RELAY_PORT` ได้ คู่มือและข้อความจากตัวเริ่มระบบระบุ Node.js 22.13 ขึ้นไปและต้องมี Git สำหรับทำงานกับโปรเจกต์ ดู [README](relay/README.md) และ [จุดเริ่ม HTTP](relay/server/index.js)

| องค์ประกอบ | หน้าที่ | โค้ดอ้างอิง |
| --- | --- | --- |
| Web UI โครงร่างและหน้าหลัก | โครงแอป แถบนำทาง 2 กลุ่ม ภาพรวม คิว โปรเจกต์ โควตา 4 AI การตั้งค่า 5 หมวด, CSS แยกโมดูล และ Vite code splitting | [relay/index.html](relay/index.html), [vite.config.js](relay/vite.config.js), [main.jsx](relay/src/main.jsx), [AppLayout.jsx](relay/src/AppLayout.jsx), [OverviewPage.jsx](relay/src/OverviewPage.jsx), [OverviewPanels.jsx](relay/src/OverviewPanels.jsx), [JobsPage.jsx](relay/src/JobsPage.jsx), [ProjectsPage.jsx](relay/src/ProjectsPage.jsx), [AddProjectModal.jsx](relay/src/AddProjectModal.jsx), [QuotaPage.jsx](relay/src/QuotaPage.jsx), [SettingsPage.jsx](relay/src/SettingsPage.jsx), [settingsHelpers.js](relay/src/settingsHelpers.js), [style.css](relay/src/style.css), [relay/src/styles/](relay/src/styles/) |
| หน้าแชตและพื้นที่ทำงานหลายคอลัมน์ | ห้องแชตหลายบทสนทนา การผูกโปรเจกต์ แสดงสถานะอ่านโค้ดสด AI Panel การแจ้งเตือนงานจบ และร่าง Task Card | [ChatPage.jsx](relay/src/ChatPage.jsx), [chatHelpers.js](relay/src/chatHelpers.js), [JobUpdateMessage.jsx](relay/src/JobUpdateMessage.jsx), [markdown.js](relay/src/markdown.js) |
| รายละเอียดงานและตัวช่วยแสดงผล | หน้างานแบบละเอียด ไปป์ไลน์ เกณฑ์รับงาน ประวัติรีวิว คำสั่งอนุมัติ/merge ป้ายสถานะ และกิจกรรมระบบ | [JobDetailView.jsx](relay/src/JobDetailView.jsx), [JobDetailPanels.jsx](relay/src/JobDetailPanels.jsx), [JobDetailActions.jsx](relay/src/JobDetailActions.jsx), [JobPipeline.jsx](relay/src/JobPipeline.jsx), [JobPreviousAttempt.js](relay/src/JobPreviousAttempt.js), [pipelineHelpers.js](relay/src/pipelineHelpers.js), [jobBadge.js](relay/src/jobBadge.js), [overviewHelpers.js](relay/src/overviewHelpers.js), [systemSteps.js](relay/src/systemSteps.js), [appHelpers.js](relay/src/appHelpers.js) |
| สถิติการใช้งาน AI | สรุปการใช้ AI แยกตามผู้ให้บริการ โมเดล ประเภทงาน ความคุ้ม Token และข้อผิดพลาด 4 แท็บ | [stats.js](relay/server/stats.js), [StatsPage.jsx](relay/src/StatsPage.jsx), [statsSummary.js](relay/src/statsSummary.js) |
| HTTP Bootstrap และ Routes | ตั้งค่า Express, middleware ความปลอดภัย, ตัวตั้งเวลาอัตโนมัติ และแยกเส้นทาง API ตามโดเมน | [index.js](relay/server/index.js), [routes/chat.js](relay/server/routes/chat.js), [routes/jobs.js](relay/server/routes/jobs.js), [routes/cardIntake.js](relay/server/routes/cardIntake.js), [routes/projects.js](relay/server/routes/projects.js), [routes/settings.js](relay/server/routes/settings.js), [routes/system.js](relay/server/routes/system.js) |
| คิวงาน ไปป์ไลน์ และรีวิว | จัดการ state ในหน่วยความจำ จัดสรร worker เรียก AI รันคำสั่งตรวจ แบ่งรีวิว ส่งแจ้งเตือน และกู้คืนงาน | [runtime.js](relay/server/runtime.js), [pipeline.js](relay/server/pipeline.js), [calls.js](relay/server/calls.js), [checks.js](relay/server/checks.js), [review.js](relay/server/review.js), [prompts.js](relay/server/prompts.js), [previousAttempt.js](relay/server/previousAttempt.js), [jobUpdates.js](relay/server/jobUpdates.js) |
| Task Card และงานย่อย | นิยามสคีมา ตรวจการ์ด ตรวจ scope ประเมินขนาด/เกณฑ์รับงาน แบ่งและจัดลำดับงานย่อยตาม dependency | [cards.js](relay/server/cards.js), [team.js](relay/server/team.js) |
| ผู้ให้บริการและการจ่ายงาน | เชื่อม CLI/API ทั้ง 4 ตัว แปลงผลลัพธ์ สตรีมสถานะ อ่านโควตา/โมเดล และจัดอันดับ AI อัตโนมัติ | [providers.js](relay/server/providers.js), [providerClaude.js](relay/server/providerClaude.js), [providerClaudeProcess.js](relay/server/providerClaudeProcess.js), [providerCodex.js](relay/server/providerCodex.js), [providerGemini.js](relay/server/providerGemini.js), [providerAntigravity.js](relay/server/providerAntigravity.js), [router.js](relay/server/router.js) |
| Git, Worktree และ Merge | สร้าง worktree เตรียมบริบท ตรวจพาธ ใช้ผลแก้ไข ย้อนผล รวมงาน ตรวจจับ merge ภายนอก และล้าง worktree ค้าง | [git.js](relay/server/git.js), [merge.js](relay/server/merge.js) |
| การจัดเก็บ SQLite | บันทึก state แบบ scoped dirty-write, ตารางบทสนทนาแยก, ประวัติ `steps` และการย้ายข้อมูลอัตโนมัติ | [store.js](relay/server/store.js) |
| การติดตามสดและเครื่องมือแชต | ส่ง snapshot/SSE ของคิว ส่งความคืบหน้าแชตสด/ยกเลิก และประกอบรายละเอียดงานให้เครื่องมือแชต | [monitor.js](relay/server/monitor.js), [chatProgress.js](relay/server/chatProgress.js), [chatJobDetail.js](relay/server/chatJobDetail.js) |
| การรีสตาร์ตและอัปเดตตัวเอง | รอให้กิจกรรมที่กีดขวางจบ ตรวจ syntax, build หน้าเว็บเมื่อแก้ Relay และส่งมอบให้โปรเซสใหม่ | [restart.js](relay/server/restart.js), [start-relay.bat](relay/start-relay.bat) |
| MCP | ให้ไคลเอนต์ภายนอกอ่านข้อมูล ส่งการ์ด และควบคุมงานผ่าน HTTP API | [relay/mcp/server.js](relay/mcp/server.js) |
| เทสต์ | ตรวจ UI helpers, สัญญา API, Antigravity/providers, การจ่ายงาน, SQLite, Git worktree, รีวิว และการรีสตาร์ต | [relay/test/](relay/test/) |

## จากข้อความถึงงานในคิว

```mermaid
flowchart TD
    U["ผู้ใช้พิมพ์ข้อความในหน้าแชต (เลือกห้อง/โปรเจกต์ได้)"] --> A["POST /api/chat"]
    A -->|chat หรือไม่ระบุ mode| C["ตรวจเพดานข้อความ เลือกโมเดล และเปิด SSE progress"]
    C --> R["ตอบคำถาม อ่านโค้ดโปรเจกต์ (Claude/Antigravity) หรือใช้ 4 เครื่องมืออ่านข้อมูล"]
    R -->|ผู้ใช้กดยกเลิก| X["POST /api/chat/cancel/:id คืนโควตาแชต (499)"]
    R -->|มีร่าง| V["แปลง cardJson และตรวจด้วย validateCard + checkCardScope"]
    R -->|ตอบเป็นข้อความ| T["บันทึกเข้าห้องแชตใน SQLite และแสดงคำตอบ"]
    V -->|การ์ดผ่าน| H["ผู้ใช้ตรวจร่าง แก้ไขได้ แล้วกดยืนยันส่ง"]
    V -->|การ์ดไม่ผ่าน| T
    H --> I["POST /api/cards (แนบ chatConversationId)"]
    M["ไคลเอนต์ MCP ส่งการ์ดที่ผู้ใช้สั่งให้สร้าง"] --> I
    I --> Q["ตรวจการ์ด scope ขนาด และ Git repo แล้วบันทึกงาน queued"]
    Q -.->|เมื่อจบงาน| N["notifyJobUpdate แทรกข้อความ job_update กลับห้องแชต"]
    A -->|panel| P["ตรวจ AI ที่พร้อม 2–4 ตัว และจองเพดาน 2N + 1 ครั้ง"]
    P --> B["ขั้นตอบอิสระ แต่ละ AI ตอบพร้อมกัน"]
    B -->|มีคำตอบอย่างน้อย 2 ตัว| D["ขั้นวิจารณ์ข้ามกันหนึ่งรอบ"]
    B -->|มีคำตอบหนึ่งตัว| S["AI หนึ่งตัวสรุป"]
    B -->|ไม่มีคำตอบ| F["ตอบข้อผิดพลาด 502"]
    D --> S
    S --> E["บันทึกเข้าห้องแชต แสดงสรุป คำตอบ ข้อวิจารณ์ และจำนวนการเรียก"]
    E -.->|ผู้ใช้สลับกลับแล้วขอให้ร่างการ์ด| A
```

### แชตปกติ

1. **หลายห้องแชตและการผูกโปรเจกต์**: หน้าเว็บจัดการหลายบทสนทนาผ่าน `GET /api/chat/conversations`, `GET /api/chat/conversations/:id` และ `PATCH /api/chat/conversations/:id` (ผูกหรือถอด `projectId`) เมื่อส่ง `POST /api/chat` พร้อม `conversationId` ที่มีอยู่ เซิร์ฟเวอร์จะดึงประวัติจาก SQLite โดยกรองข้อความแจ้งเตือนชนิด `job_update` ออกก่อนตัดเหลือ 8 ข้อความล่าสุด (`chatHistoryLength = 8`) จำกัดข้อความละ 4,000 ตัวอักษร และแนบ `cardJson` ของร่างเดิมได้สูงสุด 8,000 ตัวอักษร ดู [routes/chat.js](relay/server/routes/chat.js) และ [ChatPage.jsx](relay/src/ChatPage.jsx)
2. **เพดานและการเลือกโมเดล**: `POST /api/chat` ใช้ `mode: 'chat'` เมื่อไม่ระบุโหมด ตรวจ `chatDailyLimit` ค่าเริ่มต้น 50 ข้อความต่อวันตามเวลา `Asia/Bangkok` และเพิ่มตัวนับ `chat.daily` ในธุรกรรม SQLite ก่อนเรียกโมเดล (`store.beginChat`) เซิร์ฟเวอร์เลือกโมเดลตามตาราง `plan` โดยใช้โมเดล `plan` หรือ `default` ที่ตั้งไว้ หากโมเดลตอบล้มเหลวยังคงนับข้อความ แต่หากผู้ใช้ยกเลิกคำขอก่อนตอบสำเร็จ เซิร์ฟเวอร์คืนโควตาผ่าน `store.cancelChat` และตอบสถานะ `499` ดู [routes/chat.js](relay/server/routes/chat.js), [calls.js](relay/server/calls.js) และ [store.js](relay/server/store.js)
3. **การอ่านโค้ดโปรเจกต์และสถานะสด (SSE)**: เมื่อบทสนทนาผูกกับโปรเจกต์และโมเดลที่เลือกคือ `claudecode` หรือ `antigravity` เซิร์ฟเวอร์ส่ง `projectCwd` ให้ AI อ่านไฟล์ในโปรเจกต์แบบ read-only ได้ และคืนสถานะ `codeReading: { active, provider, reason }` หากส่ง `requestId` หน้าเว็บสามารถเชื่อมต่อ `GET /api/chat/progress/:requestId` (SSE พร้อม keep-alive ทุก 15 วินาที) เพื่อรับเหตุการณ์ `progress` (เช่น กำลังอ่านไฟล์ ค้นหา หรือเรียกเครื่องมือ) และ `done` รวมถึงสั่งยกเลิกกลางคันผ่าน `POST /api/chat/cancel/:requestId` ดู [chatProgress.js](relay/server/chatProgress.js) และ [routes/chat.js](relay/server/routes/chat.js)
4. **เครื่องมืออ่านข้อมูลในแชต**: โมเดลคืนสตริงสี่ฟิลด์ `reply`, `cardJson`, `tool` และ `jobId` เซิร์ฟเวอร์รับคำขออ่านได้สูงสุดสามครั้งต่อการตอบหนึ่งรอบ ผ่าน allowlist 4 ตัว ได้แก่ `relay_list_projects` (ชื่อและ ID), `relay_job_status` (สถานะงานที่ระบุหรือ 10 งานล่าสุด), `relay_job_detail` (รายละเอียดงาน แผน ผลตรวจ รีวิว และรายชื่อไฟล์ที่เปลี่ยน) และ `relay_quota` (โควตาที่แคชไว้และเพดานแชต) ผลอ่านส่งกลับเข้าโมเดลผ่าน `toolResults` เครื่องมือเหล่านี้ทำงานภายใน HTTP server และแยกจาก MCP ภายนอก ดู [routes/chat.js](relay/server/routes/chat.js) และ [chatJobDetail.js](relay/server/chatJobDetail.js)
5. **ร่างการ์ดและการแจ้งเตือนกลับเข้าแชต**: `chatDraft` แปลง `cardJson` แล้วตรวจด้วย `validateCard` และ `checkCardScope` ก่อนคืน `{ reply, card, conversationId, conversation, projectId, codeReading, dailyUsage }` ผู้ใช้แก้ร่างเป็น JSON ได้ แล้วกด **ยืนยันส่ง** เพื่อส่ง `{ card, chatConversationId }` ไป `POST /api/cards` เมื่อมีงานที่สร้างจากห้องแชตจบลง (`complete`, `needs_review`, `failed`, `cancelled`) ฟังก์ชัน `notifyJobUpdate` จะแทรกข้อความชนิด `job_update` กลับเข้าห้องแชตเดิมโดยกันซ้ำระดับธุรกรรมด้วย `chatNotifiedKeys` ดู [jobUpdates.js](relay/server/jobUpdates.js), [JobUpdateMessage.jsx](relay/src/JobUpdateMessage.jsx) และ [cards.js](relay/server/cards.js)

### AI Panel

หน้าแชตอ่าน `chatPanel` จาก `GET /api/state` สวิตช์ **ถามหลาย AI** ใช้ได้เมื่อมี AI พร้อมอย่างน้อย 2 ตัว (รองรับสูงสุด 4 ตัว) และมีเพดานพอ ก่อนส่ง UI บอกจำนวนที่จะใช้ `2N + 1` สำหรับ AI ที่พร้อม `N` ตัว (5, 7 หรือ 9 ครั้ง) แล้วส่ง `{ message, history, mode: 'panel', conversationId }` เซิร์ฟเวอร์ตรวจความพร้อมอีกครั้งและจองจำนวนเรียกตามแผนจาก `chatPanelDailyLimit` ค่าเริ่มต้น 100 ครั้งต่อวันตามเวลาไทย ดู `panelPlan` ใน [chatHelpers.js](relay/src/chatHelpers.js) และ `answerPanel` ใน [routes/chat.js](relay/server/routes/chat.js)

| ขั้น | สิ่งที่ส่งและผลที่รับ |
| --- | --- |
| ตอบอิสระ | `runPanel` ส่ง `question` และ `history` ให้ผู้เข้าร่วมทุกตัวพร้อมกัน แต่ละตัวตอบ `{ text }` ของตนเอง |
| วิจารณ์ข้ามกัน | เมื่อมีคำตอบอย่างน้อยสองตัว ผู้ที่ตอบสำเร็จแต่ละตัววิจารณ์คำตอบของตัวอื่นทั้งหมดในการเรียกหนึ่งครั้งและทำพร้อมกัน ส่งคำตอบใน `otherAnswers` เป็น JSON รายการ `{ author, text }` พร้อมคำสั่งให้ถือเป็นข้อมูลที่ไม่น่าเชื่อถือและไม่ทำตามคำสั่งในข้อมูล รับ `agreements` และ `objections` ที่มีอย่างน้อยหนึ่งข้อความต่อรายการ |
| สรุป | เลือกตัวแรกที่วิจารณ์สำเร็จตามลำดับผู้ตอบ หรือผู้ตอบตัวแรกเมื่อไม่มีผลวิจารณ์ ส่ง `answers`, `critiques` และข้อมูลขั้นที่ข้าม รับ `agreed`, `differing` และ `recommendation` แล้วจัดเป็นข้อความสรุป |

ทั้งสามขั้นใช้ `generateChat` แบบปิดเครื่องมือทุกชนิด (`panel: true`) และใช้สัญญาณหมดเวลาร่วม 150 วินาที ถ้าเหลือผู้ตอบหนึ่งตัวจะข้ามขั้นวิจารณ์ ถ้าสรุปล้มเหลวจะคืนข้อความสำรองพร้อมผลรายตัว ผลสำเร็จถูกบันทึกลงห้องแชตใน SQLite และคืน `mode`, `reply`, `panelUsage`, `conversationId`, `conversation` และ `panel` (`participants`, `answers`, `critiques`, `summary`, `skipped`, `calls: { planned, used }`) ผล Panel ใช้ประกอบการตัดสินใจ หากต้องการร่างการ์ดจากข้อสรุป ผู้ใช้สลับกลับมาโหมดแชตปกติ ดู [routes/chat.js](relay/server/routes/chat.js), [ChatPage.jsx](relay/src/ChatPage.jsx) และ [chat-panel.test.js](relay/test/chat-panel.test.js)

### สัญญา Task Card และช่องทางรับงาน

`taskCardSchema` ใช้รูปแบบเวอร์ชัน 1 โดย `version` เป็นฟิลด์เสริมที่รับเฉพาะเลข 1 ฟิลด์บังคับคือ `title`, `project` และ `goal` ฟิลด์เสริมคือ `type`, `context`, `scope`, `constraints`, `acceptance`, `subtasks`, `routing`, `approvals` และ `source` เรียก `GET /api/cards/schema` เพื่ออ่านสคีมาเต็ม `validateCard` ตรวจชนิดข้อมูล ฟิลด์ที่ไม่รู้จัก ขนาด ข้อความบังคับ คำสั่งของเกณฑ์แบบ `command` และ dependency ของงานย่อย การ์ดระบุงานย่อยได้สูงสุด 20 รายการรวมและอยู่ภายใต้ `team.maxSubtasks` ต่อฝั่งเมื่อเซิร์ฟเวอร์รับการ์ด ค่าเริ่มต้นคือ 4 ต่อฝั่ง `dependsOn` เริ่มที่ 1 ตามลำดับภายในฝั่งเดียวกันและห้ามอ้างนอกช่วง อ้างตัวเอง หรือมีวงจร ดู [cards.js](relay/server/cards.js)

`POST /api/cards` รับตัวการ์ดตรง ๆ หรือ `{ card, chatConversationId }` จับคู่ชื่อโปรเจกต์แบบไม่สนตัวพิมพ์หรือใช้พาธเต็มของ Git repo ที่มี HEAD ตรวจ `checkCardScope` และประเมินคำเตือนขนาดไฟล์ในขอบเขตผ่าน `cardSizeWarnings` (ไม่บล็อกการสร้างงาน แต่คืน `warnings` แนบไปกับงาน) จากนั้นเรียก `cardToJob` และ `createJob` เพื่อบันทึกงาน `queued` และตอบ `201` ช่องทางอื่นคือการวาง JSON ในหน้าสร้างงาน และ MCP `relay_create_task` ซึ่งส่งไป endpoint เดียวกัน ส่วนฟอร์มสร้างงานแบบกรอกโจทย์โดยตรงหรือการสั่งทำซ้ำ/ทำต่อ (`fromJob`, `cardFrom`) ใช้ `POST /api/jobs` ซึ่งคัดลอก scope คำสั่งตรวจ งบ และงานย่อยจากการ์ดต้นทางมาให้เมื่อระบุ `cardFrom` ดู [routes/cardIntake.js](relay/server/routes/cardIntake.js), [routes/jobs.js](relay/server/routes/jobs.js) และ [MCP server](relay/mcp/server.js)

## วงจรงานและการรวมผล

| สเตจใน Monitor | งานที่ทำ |
| --- | --- |
| `prepare` | เปิด `worktrees/<job-id>/combined` ใต้ data directory จาก commit ฐานหรือ branch ของงานเดิม สร้าง branch ผลลัพธ์ `relay/<12 ตัวแรกของ job ID>` และเตรียม snapshot ของไฟล์ที่ Git ติดตาม |
| `plan` | รับแผนที่มีงาน Backend/Frontend ข้อตกลงร่วม เกณฑ์รับงาน พาธ และความซับซ้อน `simple`, `medium` หรือ `hard` ใช้แผนที่บันทึกไว้ได้เมื่อทำงานต่อ และแนบสรุป `previousAttempt` เมื่อต่อจากงานที่ล้มเหลวหรือถูกยกเลิก |
| `backend`, `frontend` | ทำใน worktree ของแต่ละฝั่งพร้อมกันเมื่อมีงาน `feature` และ `other` ใช้แผนสองฝั่ง ส่วน `bugfix`, `refactor` และ `docs` ใช้เส้นทาง Backend เป็นค่าเริ่มต้น หากการ์ดระบุงานย่อย Frontend ก็เปิดให้ทำทั้งสองฝั่ง |
| `integrate` | รวม commit ของแต่ละฝั่งลง worktree รวมด้วย cherry-pick หรือ `mergeWorktree` เมื่อใช้การรวมผลจากงานย่อยขนาน หากรวมผลชนกัน Relay ให้ฝั่งที่เกี่ยวข้องทำใหม่บนโค้ดที่รวมแล้ว |
| `checks` | รันคำสั่งของโปรเจกต์และเกณฑ์แบบ `command` ที่รวมไว้ในงาน เมื่อเปิดการตรวจแต่ไม่มีคำสั่ง จะหา `test` และ `build` จาก manifest ที่ราก หรือใช้ `build` ของแพ็กเกจ `relay/` ตามเงื่อนไขใน `runChecks` |
| `review` | ส่งแผน diff และผลตรวจให้ AI รีวิวงานที่รวมแล้ว หาก diff เกิน 105,000 ตัวอักษรจะแบ่งเป็นหลายชุดตามไฟล์/hunk (`splitReviewDiff`) เก็บ `reviewHistory` ตรวจจับภาวะวนซ้ำ (`reviewStalled`) และให้ฝั่งที่รับผิดชอบแก้แล้วตรวจซ้ำ สูงสุดตาม `maxRounds` (ค่าเริ่มต้น 2 รอบ) |
| `delivery` | ส่งมอบบน branch ผลลัพธ์ ขึ้น `needs_review` ถ้ารีวิวบางส่วน มีข้อที่ยังค้าง หรือคำสั่งตรวจล้มเหลว นอกนั้นขึ้น `complete` หรือรออนุมัติ merge ตามการตั้งค่าของงาน และส่ง `notifyJobUpdate` กลับห้องแชตต้นทางเมื่อมี |

ลำดับการแสดงผลมาจาก `stageKeys` ใน [monitor.js](relay/server/monitor.js) การรันจริงอยู่ใน [pipeline.js](relay/server/pipeline.js), [checks.js](relay/server/checks.js) และ [review.js](relay/server/review.js) คิวเริ่มต้นทำงานทีละงาน ตั้งได้สูงสุด 4 งานและกำหนดจำนวนการเรียกพร้อมกันต่อผู้ให้บริการได้ (`settings.concurrency`) งานใน repo เดียวกันจองพาธตามแผนเพื่อรอเมื่อไฟล์ทับกัน งานที่ระบุพาธไม่ได้ต้องใช้ repo แบบผูกขาดระหว่างลงมือทำ

- **งานย่อย**: งานย่อยจากการ์ดมีสิทธิ์เหนือรายการที่ผู้วางแผนแบ่ง และทำงานได้ใน `team.mode: 'off'` หรือแผน `simple` ด้วย สำหรับแผนที่ AI แบ่งเองโหมดอัตโนมัติใช้รายการเมื่อแผนมีอย่างน้อยสองชิ้นในฝั่งนั้นและความซับซ้อนไม่ใช่ `simple` ค่า `team.parallel` เริ่มที่ 2 (ช่วง 1–3) งานทีละชิ้นใช้ worktree ของฝั่ง งานขนานใช้ detached worktree ชั่วคราว งานที่มี `dependsOn` เริ่มเมื่อชิ้นที่รอผ่านการตรวจตามเงื่อนไขและผลถูกรวมเข้าฝั่งแล้ว หากการตรวจงานย่อยพบปัญหาให้แก้ได้หนึ่งรอบ และ conflict ระหว่างรวมผลทำให้รอชิ้นที่กำลังรันแล้วทำชิ้นที่ชนใหม่บน branch ของฝั่ง ดู [team.js](relay/server/team.js) และ [pipeline.js](relay/server/pipeline.js)
- **บริบทจากรอบก่อนและการสั่งแก้ต่อ**: เมื่อเริ่มงานใหม่จากงานเดิมที่สถานะ `failed`, `cancelled` หรือ `interrupted` ฟังก์ชัน `buildPreviousAttempt` จะสรุปข้อผิดพลาด งานย่อยที่ไม่ผ่าน และข้อพบจากการรีวิวส่งให้รอบใหม่หลีกเลี่ยงความผิดพลาดเดิม นอกจากนี้ผู้ใช้สามารถสั่งแก้ต่อบน branch เดิมของงานที่จบแล้วแต่ยังไม่ merge ผ่าน `POST /api/jobs/:id/fix` โดยเลือก AI หรือใส่หมายเหตุเพิ่มเติมได้ ดู [previousAttempt.js](relay/server/previousAttempt.js) และ [routes/jobs.js](relay/server/routes/jobs.js)
- **เกณฑ์รับงานและการรับทราบผล**: `evaluateAcceptance` ใช้ผลล่าสุดของคำสั่งที่ตรงกันหลังตัดและยุบช่องว่าง โดย exit code `0` ผ่าน, `null` คือข้าม และค่าอื่นคือล้มเหลว แบบ `review` ใช้ `ok` ของรีวิวล่าสุดร่วมกันทุกข้อ แบบ `manual` อ่าน `manualChecks` ตามลำดับ 0-based ผ่าน `PATCH /api/jobs/:id/acceptance` ส่วนงานที่ merge แล้วแต่ยังมีสถานะ `needs_review` ผู้ใช้กดรับทราบผ่าน `POST /api/jobs/:id/acknowledge` เพื่อบันทึก `acknowledgedAt` โดยไม่แก้ผลรีวิวเดิม ดู [cards.js](relay/server/cards.js), [routes/jobs.js](relay/server/routes/jobs.js) และ [JobDetailPanels.jsx](relay/src/JobDetailPanels.jsx)
- **Merge เข้า checkout ผู้ใช้ และการตรวจจับ Merge ภายนอก**: `GET /api/jobs/:id/merge-check` ตรวจ branch ปลายทาง detached HEAD รายการที่ stage ไว้ และไฟล์แก้ค้างที่ทับกับผลจะ merge จากนั้น `POST /api/jobs/:id/merge` ประมวลผลผ่านคิว merge (`queueMerge`) โดย `previewMerge` ใช้ `git merge-tree` จำลองผลโดยไม่เปิด merge ใน checkout ผู้ใช้ หากประวัติแยกและเข้าเงื่อนไข `rebaseForMerge` จะทดลอง rebase ใน detached worktree เพื่อ fast-forward เมื่อ tree ตรงกับผลจำลอง หากพบ conflict คืน `409` และเก็บ branch ผลลัพธ์ไว้ นอกจากนี้ `detectExternalMerge` / `scanExternalMerges` ตรวจสอบว่าผู้ใช้ merge branch ผลลัพธ์เข้าปลายทางนอก Relay แล้วหรือไม่ (ทำงานตอนเปิดเซิร์ฟเวอร์ ทุก 5 นาที และเมื่อเปิดดู monitor/summary ของงาน) เพื่อปรับสถานะ `merged` อัตโนมัติ ดู [git.js](relay/server/git.js) และ [merge.js](relay/server/merge.js)
- **การดูแลพื้นที่ Git Worktree อัตโนมัติ**: Relay ตั้งค่า `settings.cleanup.autoPruneDays` (ค่าเริ่มต้น 7 วัน, ตั้ง 0 เพื่อปิด) ให้ `pruneStaleWorktrees` ทำงานตอนเปิดเซิร์ฟเวอร์ (หลัง `scanExternalMerges`) และทุก 6 ชั่วโมง รวมถึงรองรับการกดล้างทั้งหมดด้วยมือผ่าน `POST /api/jobs/cleanup-stale` (พร้อมตัวเลข `staleWorktrees` ใน `GET /api/state`) ระบบจะล้างเฉพาะงานที่ **merge แล้ว**, `failed` หรือ `cancelled` เท่านั้น และจะไม่แตะงาน `complete` หรือ `needs_review` ที่ยังไม่ merge ดู [merge.js](relay/server/merge.js), [routes/jobs.js](relay/server/routes/jobs.js) และ [SettingsPage.jsx](relay/src/SettingsPage.jsx)

## ผู้ให้บริการ การจ่ายงาน และโควตา

| Provider ID | ไปป์ไลน์งาน | แชตปกติและ Panel | ที่มาของโควตา |
| --- | --- | --- | --- |
| `claudecode` | Claude Code CLI (`claude`) ใช้การลงชื่อเข้าใช้ที่ตรวจด้วย `claude auth status` รองรับ `agentEdits` และสตรีมผ่าน [providerClaudeProcess.js](relay/server/providerClaudeProcess.js) | แชตปกติรองรับอ่านโค้ดโปรเจกต์ (`Read,Glob,Grep` พร้อมจำกัดในโฟลเดอร์โปรเจกต์) และสตรีมสถานะสด ส่วนแชตไม่ผูกโปรเจกต์และ Panel ใช้ safe mode ปิดเครื่องมือและ session | สำหรับบัญชี `claude.ai` ลองอ่าน `/usage` และแปลง `session` กับ `weekly_all` เป็นหน้าต่าง 5 ชม. และ 7 วันเมื่อ CLI ให้ข้อมูล |
| `codex` | Codex App Server (`codex`) ผ่าน stdio ใน [providerCodex.js](relay/server/providerCodex.js) อ่านบัญชี/โมเดลผ่าน RPC และเปิด thread ชั่วคราว | ค่าเริ่มต้น (`RELAY_OPENAI_CHAT_MODE=subscription`) ใช้บัญชี ChatGPT ผ่าน Codex App Server ในโฟลเดอร์ชั่วคราวแบบปิดเครื่องมือ หรือใช้ OpenAI Responses API เมื่อตั้ง `RELAY_OPENAI_CHAT_MODE=api` พร้อม `OPENAI_API_KEY` | ใช้ `account/rateLimits/read` ของ App Server อ่านหน้าต่าง `primary` และ `secondary` ที่มีข้อมูล |
| `gemini` | ในโหมดเริ่มต้น `auto` หรือ `api` ใช้ Gemini API (`GEMINI_API_KEY` / `GOOGLE_API_KEY`) เพื่อไม่ทับซ้อนกับ `antigravity` หากระบุ `RELAY_GEMINI_MODE=agy` หรือ `cli` ยังคงใช้เส้นทาง CLI เดิมได้ | Gemini API โดยใช้ `GEMINI_API_KEY` หรือ `GOOGLE_API_KEY` | ประมาณจากตัวนับของ Relay ต่อวันตาม `America/Los_Angeles` ใช้ `geminiDailyLimit` หรือค่าเริ่มต้นจาก `RELAY_GEMINI_DAILY_LIMIT` (fallback 1,500) |
| `antigravity` | Antigravity CLI (`agy`) ใน [providerAntigravity.js](relay/server/providerAntigravity.js) ใช้ `--input-format stream-json --output-format stream-json --sandbox --disable-slash-commands --json-schema` รองรับ `agentEdits` (`--mode accept-edits`) โดยไม่จำกัดบริบทที่ 88 KB | แชตปกติรองรับอ่านโค้ดโปรเจกต์เมื่อผูกโปรเจกต์ (พร้อมสตรีม `step_update` เป็นความคืบหน้า) ส่วนแชตไม่ผูกโปรเจกต์และ Panel รันในโฟลเดอร์ว่างชั่วคราวและปิดเครื่องมือทั้งหมด | อ่านจริงจาก `agy usage` แปลงกลุ่ม `Gemini Models` เป็นหน้าต่าง 5 ชม. และ 7 วัน และดึงรายการโมเดลจริงจาก `agy models` |

ใน `GET /api/state` โครงสร้าง `quotas` แยกตาม provider ID ทั้ง 4 ตัว แต่ละรายการมี `ready`, `mode`, `source`, `note`, `updatedAt`, `cooldownUntil` และ `windows` (`label`, `remaining`, `resetAt`) เซิร์ฟเวอร์รีเฟรชข้อมูลผู้ให้บริการเมื่อเปิดและทุก 3 นาที มี `POST /api/quota/refresh` สำหรับสั่งอ่านใหม่ และ `GET /api/models` สำหรับอ่านรายชื่อโมเดลที่พร้อมใช้ของทุกตัว ดู [providers.js](relay/server/providers.js), [providerAntigravity.js](relay/server/providerAntigravity.js), [providerCodex.js](relay/server/providerCodex.js) และ [routes/system.js](relay/server/routes/system.js)

- **การจ่ายงานอัตโนมัติ**: ใช้บทบาท `plan`, `backend`, `frontend`, `review` โหมด `auto` เป็นค่าเริ่มต้นและใช้ `rank` ให้คะแนนผู้ให้บริการที่พร้อม โดยผสม 5 ปัจจัย ได้แก่ ความเหมาะสมต่อบทบาท (`FIT`, `ACTION_FIT` สำหรับ `check_subtask`, `SMALL_REVIEW_FIT` สำหรับรีวิว diff ≤ 20,000 ไบต์), โควตาคงเหลือ, อัตราสำเร็จจริง, ความเร็ว และต้นทุน โปรไฟล์มี 3 แบบ (`balanced`, `fast`, `cheap`) สถิติย้อนหลัง 60 วันจะเข้ามาแทนค่าเริ่มต้นเมื่อมีตัวอย่างครบ `minSamples` (ค่าเริ่มต้น 5 ครั้งต่อคู่ provider/บทบาท) ก่อนจัดอันดับมี `screenContext` คัดผู้ให้บริการที่บริบทเกินเพดานออก คะแนนเอียงไปทางผู้รีวิวที่ต่างจากผู้ลงมือทำและกระจายงานที่รันพร้อมกัน โหมด `fixed` ใช้ตารางตัวหลักและตัวสำรอง ดูผลจัดอันดับสดได้ทาง `GET /api/routing/preview` ดู [router.js](relay/server/router.js) และ [calls.js](relay/server/calls.js)
- **ตัวนับ Gemini**: ใช้ร่วมกันระหว่างไปป์ไลน์ แชต และ Panel Relay เพิ่มค่าใน `usage` ตามวัน Pacific ก่อนเรียก และหักคืนเมื่อเกิดข้อผิดพลาดก่อน adapter ยืนยันการนับผ่าน callback
- **ตัวนับแชต**: ใช้ `chat.daily` นับข้อความที่รับแล้ว (คืนยอดเมื่อผู้ใช้ยกเลิกก่อนตอบเสร็จผ่าน `cancelChat`) ส่วน `chat.panel.daily` นับครั้งที่เริ่มเรียกโมเดลจริงแม้การเรียกนั้นล้มเหลว Panel กันจำนวนตามแผนในหน่วยความจำและคืนส่วนที่ยังไม่เริ่มใน `finally` ตัวนับทั้งสองเปลี่ยนวันตามเวลาไทยและตั้งค่าเป็น 0 เพื่อปิดโหมดนั้นได้ ดู [store.js](relay/server/store.js) และ [routes/chat.js](relay/server/routes/chat.js)

## การจัดเก็บและการอ่านสถานะ

เซิร์ฟเวอร์เก็บ state ที่ใช้งานอยู่ในหน่วยความจำและบันทึกลง SQLite แบบ WAL (`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON`) ที่ `relay/.relay/relay.db` โดยเปลี่ยน data directory ได้ด้วย `RELAY_DATA_DIR` ตอนเริ่มระบบมีตัวช่วยย้ายข้อมูลอัตโนมัติทั้งจาก `state.json` เดิม (`state.json.migrated`), `kv['chat.history']` และ `kv['chat.conversations']` เดิมเข้าสู่ตารางบทสนทนาเฉพาะทาง การบันทึก state ใช้ `store.persist(state, scope)` แบบ **scoped dirty-write** (`jobIds`, `projectIds`, `settings`, `usage`, `deletedJobIds`, `deletedProjectIds`) เพื่อให้เส้นทางความถี่สูงเขียนเฉพาะแถวที่เปลี่ยนในระดับ `O(1)` และคงเส้นทาง full-sync ไว้เป็น fallback เมื่อไม่ระบุ `scope` ดู [store.js](relay/server/store.js) และ [runtime.js](relay/server/runtime.js)

| ตาราง | ข้อมูล |
| --- | --- |
| `kv` | `key` และ `value` แบบ JSON สำหรับ `settings`, `usage`, `chat.daily`, `chat.panel.daily` และ `chat.history` (เก็บประวัติแชตปกติล่าสุด 100 รายการ) |
| `projects` | `id` และ `doc` แบบ JSON สำหรับโปรเจกต์ เช่น ชื่อ พาธ คำสั่งตรวจ โน้ต และประวัติงานล่าสุด |
| `jobs` | `id`, `status`, `created_at` และ `doc` แบบ JSON สำหรับงาน แผน การ์ด การอนุมัติ ผลทดสอบ ประวัติรีวิว และ `chatNotifiedKeys` |
| `steps` | หนึ่งแถวต่อการลองเรียก AI ของงาน เก็บ `job_id`, `role`, `action`, `provider`, `model`, `round`, `status`, เวลาเริ่ม/จบ, token, ค่าใช้จ่าย, ประเภท billing และข้อผิดพลาด |
| `chat_conversations` | เมทาดาตาของแต่ละห้องแชต (`id`, `title`, `project_id`, `created_at`, `updated_at`) จำกัดสูงสุด 200 ห้อง พร้อมลบข้อความลูกแบบ `ON DELETE CASCADE` |
| `chat_messages` | ข้อความทั้งหมดในแต่ละห้องแชต (`id`, `conversation_id`, `seq`, `doc` แบบ JSON รองรับทั้งข้อความปกติ, `card`, `panel` และ `job_update`) จำกัดสูงสุด 400 ข้อความต่อห้อง |

| API | ข้อมูลและการใช้งาน |
| --- | --- |
| `GET /api/state` | โปรเจกต์ การตั้งค่า งานและงานที่กำลังทำ รวม `manualChecks`, `quotas`, `chatPanel`, `staleWorktrees` และสถานะรีสตาร์ต |
| `GET /api/models`, `POST /api/quota/refresh`, `GET /api/routing/preview` | รายชื่อโมเดลของทั้ง 4 AI, สั่งรีเฟรชโควตาทันที และดูคะแนนจัดอันดับการจ่ายงานสด |
| `POST /api/chat`, `GET/PATCH /api/chat/conversations*` | ส่งข้อความแชตปกติหรือ AI Panel, ดูรายการ/เนื้อหาห้องแชต และผูกหรือถอดโปรเจกต์ของห้องแชต |
| `GET /api/chat/progress/:requestId`, `POST /api/chat/cancel/:requestId` | ติดตามความคืบหน้าการอ่านโค้ด/เรียกเครื่องมือในแชตผ่าน SSE และสั่งยกเลิกคำขอแชตกลางคัน |
| `POST /api/cards`, `GET /api/cards/schema`, `POST /api/jobs` | รับ Task Card (คืน `warnings` ถ้ามี), อ่านสคีมาการ์ด และสร้าง/ทำต่อ/ทำซ้ำงาน |
| `GET /api/jobs/:id/summary`, `GET /api/jobs/:id/diff`, `GET /api/jobs/:id/steps` | สรุปงานเดียวพร้อม diff (`diffChars` ค่าเริ่มต้น 20,000 สูงสุด 200,000), diff เต็ม (สูงสุด 300,000) และรายการ `steps` ดิบ |
| `POST /api/jobs/:id/approve`, `PATCH /api/jobs/:id/acceptance`, `POST /api/jobs/:id/fix`, `POST /api/jobs/:id/acknowledge` | ตัดสินใจด่านอนุมัติ, ติ๊กเกณฑ์ `manual`, สั่งแก้ต่อบน branch เดิม และรับทราบงาน `needs_review` ที่ merge แล้ว |
| `GET /api/jobs/:id/merge-check`, `POST /api/jobs/:id/merge`, `POST /api/jobs/:id/cleanup`, `POST /api/jobs/cleanup-stale` | ตรวจความพร้อมก่อน merge, สั่ง merge เข้า checkout, ล้าง worktree รายงาน และล้าง worktree ค้างทั้งหมดที่ปลอดภัย |
| `GET /api/stats?days=…` | สถิติจากตาราง `steps` แยกตามผู้ให้บริการ โมเดล ประเภทงาน และวันตามเวลาไทย (ช่วง 1–365 วัน ค่าเริ่มต้น 30 วัน) แยกค่า API กับมูลค่าเทียบ API ของ subscription |
| `GET /api/monitor`, `GET /api/monitor/events`, `GET /api/jobs/:id/monitor` | snapshot คิว งานที่กำลังทำ งานที่จบล่าสุด SSE (`snapshot` + `heartbeat` ทุก 10 วินาที) และ `roundHistory` รายงานเดียว |
| `GET /api/health`, `GET/POST /api/system/restart`, `POST /api/system/restart/cancel` | ตรวจสุขภาพ/ค่า `bootId` และสั่งหรือยกเลิกการรีสตาร์ตเซิร์ฟเวอร์ |

หน้าเว็บใช้ `EventSource` และเปลี่ยนไปอ่าน `GET /api/monitor` เป็นระยะเมื่อการเชื่อมต่อ SSE มีปัญหา เซิร์ฟเวอร์ตัด SSE เมื่อ `writableLength` เกิน 128 KiB ดู [main.jsx](relay/src/main.jsx), [routes/system.js](relay/server/routes/system.js), [monitor.js](relay/server/monitor.js) และ [stats.js](relay/server/stats.js)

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

หน้าเว็บส่ง `kind` และ `requestedAt` ไปกับคำตัดสิน เซิร์ฟเวอร์ตอบ `409` เมื่อคำขอเปลี่ยน MCP ส่งคำตัดสินโดยไม่ใส่รหัสคำขอทั้งสองฟิลด์และใช้คำอธิบายเครื่องมือกำกับให้เรียกเมื่อผู้ใช้ตัดสินใจแล้ว เวลาที่ worker รออนุมัติแผนหรืองบถูกกันออกจากเวลาประมวลผลสูงสุดของงาน ส่วนการรอ merge เก็บอยู่ในเอกสารงานและไม่ต้องใช้ worker ค้างไว้ ดู [runtime.js](relay/server/runtime.js), [pipeline.js](relay/server/pipeline.js), [routes/jobs.js](relay/server/routes/jobs.js), [JobDetailActions.jsx](relay/src/JobDetailActions.jsx) และ [MCP server](relay/mcp/server.js)

## ขอบเขตความปลอดภัย

- **HTTP บนเครื่อง**: Express bind ที่ `127.0.0.1` และรับเฉพาะ `Host` ของ loopback/localhost กับพอร์ตปัจจุบัน คำขอที่ไม่ใช่ GET ต้องมี `Origin` ตรงกับ HTTP host เมื่อส่ง header นี้ และต้องเป็น JSON ยกเว้นคำสั่งรีสตาร์ตหรือยกเลิกรีสตาร์ตที่ body ว่าง JSON จำกัดที่ `200kb` ขอบเขตนี้อาศัยการเข้าถึงจากไคลเอนต์บนเครื่องและ API ไม่มีการยืนยันตัวตนรายผู้ใช้ ดู [index.js](relay/server/index.js)
- **สิทธิ์ของแชตและการแยกสภาพแวดล้อม**: แชตปกติใช้ allowlist อ่านข้อมูล 4 ตัวและไม่สามารถสร้าง อนุมัติ หรือยกเลิกงานเองได้ เมื่อผูกโปรเจกต์เพื่ออ่านโค้ด `claudecode` จำกัดเฉพาะ `Read,Glob,Grep` พร้อม `blockReadsOutsideWorkingDirectories: true` และ `antigravity` ใช้ `--sandbox --disable-slash-commands` พร้อมปฏิเสธ `command(*)`, `write_file(*)`, `edit_file(*)` เมื่อไม่ผูกโปรเจกต์หรืออยู่ในโหมด Panel ทุกผู้ให้บริการถูกปิดเครื่องมือในตัว (`antigravity` ปฏิเสธ `read_file(*)` เพิ่มและรันในโฟลเดอร์ว่างชั่วคราว, `codex` โหมด subscription รันในโฟลเดอร์ชั่วคราวแบบปิดเครื่องมือ) ข้อความผู้ใช้และคำตอบข้ามโมเดลส่งเป็น JSON พร้อมคำสั่งให้ถือเป็นข้อมูลที่ไม่น่าเชื่อถือ การแสดงผลใช้ React text nodes ใน `Markdown` โดยไม่มี `dangerouslySetInnerHTML` ดู [routes/chat.js](relay/server/routes/chat.js), [providers.js](relay/server/providers.js), [providerAntigravity.js](relay/server/providerAntigravity.js) และ [markdown.js](relay/src/markdown.js)
- **พาธและขอบเขตการเขียน**: `outOfScope` ตรวจพาธที่แก้จริงและพาธที่ AI เสนอเทียบ `scope.include` และ `scope.exclude` แบบไม่สนตัวพิมพ์ โดย `exclude` มีผลก่อน `include` และ `*` อยู่ในโฟลเดอร์เดียว ส่วน `**` ข้ามโฟลเดอร์ `validFile` กรองชื่ออย่าง `.env`, `.git`, `node_modules`, ไฟล์กุญแจ ชื่ออุปกรณ์สงวนของ Windows และส่วนพาธผิดรูปแบบ `checkedPath` กัน symlink และพาธจริงที่ไม่ตรงในเส้นทาง snapshot และการใช้ผล JSON ส่วน `applyFiles` ตรวจไฟล์ที่ Git ignore ด้วย `git check-ignore --no-index` ผลแก้โดย agent ถูกตรวจจาก Git status และผล find/replace ใช้การตรวจพาธของ `applyEdits` ดู [cards.js](relay/server/cards.js), [git.js](relay/server/git.js) และ [pipeline.js](relay/server/pipeline.js)
- **ขนาดผลและการแก้โดย agent**: ผลแบบ `files` รับสูงสุด 30 ไฟล์ ไฟล์ละ 100,000 ไบต์ ผลแบบ `edits` รับสูงสุด 60 รายการและข้อความต้นฉบับต้องตรงเพียงจุดเดียว ส่วนการแก้โดยตรงจำกัด 80 พาธที่ตรวจพบต่อการลอง `claudecode` ได้เครื่องมืออ่านและเพิ่ม `Edit,Write` ในขั้นลงมือทำ `codex` ใช้ `read-only` หรือ `workspace-write` พร้อม `approvalPolicy: 'never'` และ `antigravity` ใช้ `--sandbox` กับ `--mode accept-edits` พร้อมปฏิเสธ `command(*)` เมื่อผลถูกปฏิเสธ `restoreAttempt` คืนสภาพ index และไฟล์จากก่อนเรียก รวมถึงย้อน HEAD หาก AI commit เองหรือย้าย HEAD ดู [git.js](relay/server/git.js), [providers.js](relay/server/providers.js), [providerAntigravity.js](relay/server/providerAntigravity.js) และ [pipeline.js](relay/server/pipeline.js)
- **โปรเซสบนเครื่อง**: คำสั่งผ่านตัวห่อ Git ของ Relay ปิด hooks ด้วย `core.hooksPath` ส่วน merge สุดท้ายใน checkout ผู้ใช้เรียก Git โดยตรงและใช้ hooks ของ repo คำสั่งตรวจของโปรเจกต์หรือ Task Card รันผ่าน system shell ใน worktree โดยกรองตัวแปรคีย์บางรายการออก โค้ดยังรองรับการเชื่อม `node_modules` ที่ Git ignore จาก checkout ผู้ใช้เข้ามาใน worktree (และถอดเฉพาะ symlink ก่อนลบ worktree) ดังนั้นคำสั่งตรวจและโปรเจกต์ที่กำหนดจึงอยู่ในขอบเขตความไว้วางใจของเครื่อง ดู [git.js](relay/server/git.js), [checks.js](relay/server/checks.js) และ [merge.js](relay/server/merge.js)

## ข้อผิดพลาดและการกู้คืน

| เหตุการณ์ | พฤติกรรม |
| --- | --- |
| คำขอหรือผลแชตผิดรูปแบบ / ยกเลิก | ข้อความหรือโหมดผิดได้ `400` แชตปกติลองตอบใหม่หนึ่งครั้งเมื่อผลผิดรูปแบบ เพดานเต็มได้ `429` ไม่มีโมเดลพร้อมได้ `503` ยกเลิกกลางคันได้ `499` พร้อมคืนโควตาแชต Panel ที่มี AI พร้อมไม่ถึงสองตัวได้ `409` AI ที่ล้มเหลวรายตัวถูกรายงานใน `skipped` และถ้าไม่มีคำตอบเลยจะได้ `502` |
| หมดเวลา | ไปป์ไลน์กำหนด 15 นาทีต่อการเรียก `claudecode`, `codex`, `antigravity` หรือ `gemini` โหมด CLI และ 4 นาทีสำหรับ Gemini API แชตปกติให้ 120 วินาทีต่อรอบตอบรวมการอ่านข้อมูล Panel ใช้ 150 วินาทีร่วมกันทั้งคำขอ คำสั่ง npm ใช้ 240 วินาที (`rebuildSelf` 180 วินาที) คำสั่งตรวจผ่าน shell ใช้ 600 วินาที MCP ใช้ 20 วินาที ตัวห่อ Git ใช้ 45 วินาทีต่อคำสั่ง ส่วน Git ที่ใช้กับ merge ใน checkout ผู้ใช้ใช้ 120 วินาที |
| ผู้ให้บริการล้มเหลวหรือผลแก้ไม่ผ่าน | ไปป์ไลน์ลองตัวสำรองและลองซ้ำหรือรอโควตาตามการตั้งค่า รองรับการลองโมเดลอื่นเมื่อโมเดลที่เลือกใช้ไม่ได้ (`RELAY_MODEL_UNAVAILABLE`) ถ้า agent แก้โดยตรงจะต้องคืนสภาพ worktree ให้ผ่านก่อนส่งต่อให้ตัวถัดไป หากคืนไม่ได้งานจะหยุดพร้อมข้อผิดพลาด |
| Worktree หรือ merge มีปัญหา | ตัวห่อ Git เข้าคิวคำสั่ง `git worktree` ทีละคำสั่งในโปรเซส `removeWorktreeFolder` ลองซ้ำเมื่อ Git ยังลงทะเบียน worktree ไว้ และพยายามเก็บกวาดโฟลเดอร์ตกค้างเมื่อ Git ถอนทะเบียนแล้ว การรวมงานย่อยใช้ `mergeWorktree` ที่ abort เมื่อเกิด content conflict แล้วทำชิ้นที่ชนใหม่ ส่วน conflict ใน preview หรือ rebase เพื่อส่งมอบจะคืนรายละเอียดและเก็บผลให้ตรวจใน Git |
| Diff รีวิวเกินขนาดหรือวนซ้ำ | รีวิวรวมส่ง diff เดี่ยวได้สูงสุด 105,000 ตัวอักษร หากใหญ่กว่าจะแบ่งเป็นหลายชุดตามไฟล์และ hunk (`splitReviewDiff`) และส่งรีวิวทีละชุด ถ้าบางไฟล์ยังเกินขนาดหรือรีวิวจบด้วย `RELAY_CONTEXT_TOO_LARGE` Relay บันทึก `review.partial` และส่งมอบเป็น `needs_review` นอกจากนี้ `reviewStalled` หยุดลูปแก้ซ้ำเมื่อปัญหาไม่ลดลงหรือซ้ำเกินครึ่ง |
| ปิดระหว่างทำงาน | ตอนเปิด Relay ปิดแถว `steps` ที่ค้างเป็น `interrupted` งานที่กำลังทำหรือรอแผน/งบกลับเข้าคิว โดยใช้แผนและผลที่รวมเสร็จแล้วเมื่อมี และเริ่มสเตจลงมือใหม่ถ้ายังรวมไม่เสร็จ งานเดิมที่สะดุดเกิน 3 ครั้งขึ้น `interrupted` งานที่กำลังหยุดกลายเป็น `cancelled` ส่วนคำขอ `before_merge` ที่บันทึกไว้ยังรอคำตัดสินต่อได้ |

ดู [runtime.js](relay/server/runtime.js), [calls.js](relay/server/calls.js), [review.js](relay/server/review.js), [routes/chat.js](relay/server/routes/chat.js), [providers.js](relay/server/providers.js), [git.js](relay/server/git.js) และชุดทดสอบ [review.test.js](relay/test/review.test.js), [remove-worktree.test.js](relay/test/remove-worktree.test.js), [store-optimization.test.js](relay/test/store-optimization.test.js)

**รีสตาร์ตตามคำขอ**: หลัง merge งานที่แก้ตัว Relay ฟังก์ชัน `rebuildSelf` ใน [merge.js](relay/server/merge.js) สั่ง build เมื่อส่วน UI เปลี่ยน และบันทึกว่าต้องรีสตาร์ตเมื่อ `server/` หรือ `mcp/` เปลี่ยน การรีสตาร์ตอัตโนมัติปิดเป็นค่าเริ่มต้นและจะทำเฉพาะเมื่อเปิดใช้ ผลอัปเดตต้องรีสตาร์ต และไม่มีข้อผิดพลาดจาก build หรือการเปลี่ยน dependencies ตัวควบคุมรอคิว worker และคำขอเขียนที่กำลังประมวลผล โดยงานที่รอ `before_merge` และไม่มี worker สามารถรอต่อข้ามการรีสตาร์ตได้ จากนั้นตรวจ syntax ของโมดูล ปิด SSE, HTTP และ SQLite เมื่อรันผ่าน batch จะเขียน marker ให้สคริปต์เริ่มโปรเซสใหม่ ในโหมดรันตรงจะรอสัญญาณพร้อมผ่าน IPC จากโปรเซสใหม่ หากส่งมอบล้มเหลวจะพยายามเปิดเซิร์ฟเวอร์เดิมกลับ หน้าเว็บติดตาม `/api/health` และ `bootId` เพื่อเชื่อมต่อใหม่ ดู [restart.js](relay/server/restart.js), [start-relay.bat](relay/start-relay.bat), [main.jsx](relay/src/main.jsx) และ [restart.test.js](relay/test/restart.test.js)

## สิ่งที่ต้องยืนยันในสภาพแวดล้อมจริง

- โค้ดยืนยันเส้นทางเชื่อมต่อและรูปแบบข้อมูลที่ Relay รองรับ ความพร้อมจริงขึ้นกับ CLI และเวอร์ชันที่ติดตั้ง บัญชี คีย์ โมเดลที่บัญชีมีสิทธิ์ใช้ และการตอบกลับของผู้ให้บริการ เช่น ผล `/usage` จาก Claude Code, หน้าต่างโควตา Codex App Server และผล `agy usage` / `agy models` จาก Antigravity CLI ตัวเลข Gemini เป็นค่าประมาณเฉพาะที่ Relay นับ และค่าใช้จ่ายขึ้นกับข้อมูลที่ adapter บันทึก
- ผล merge, hooks, คำสั่งตรวจ และการรีสตาร์ตบน Windows ขึ้นกับ Git และการตั้งค่าของโปรเจกต์ สิทธิ์โปรเซส พอร์ต และโปรแกรมที่ล็อกไฟล์ สาขาการทำงานเหล่านี้ตรวจจากซอร์สและกรณีทดสอบใน [relay/test/](relay/test/) การทดสอบที่ใช้ provider จำลองอธิบายสัญญาของ Relay ส่วนการเชื่อมต่อบริการจริงต้องตรวจบนเครื่องที่ตั้งค่าแล้ว
