import { createServer } from 'node:http';

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:">
<title>LunaPilot</title><style>
:root{color-scheme:light;--ink:#17212b;--muted:#607080;--line:#dce4ea;--accent:#235f76;--paper:#f5f8fa}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{max-width:980px;margin:48px auto;padding:0 24px}header{display:flex;justify-content:space-between;align-items:end;gap:20px}
h1{font-size:30px;letter-spacing:-.04em;margin:0}p{color:var(--muted);margin:7px 0 0}.card{background:white;border:1px solid var(--line);border-radius:14px;padding:20px;margin-top:22px}
label{display:block;font-weight:600;margin-bottom:8px}textarea{width:100%;min-height:88px;padding:12px;border:1px solid var(--line);border-radius:8px;font:inherit;resize:vertical}
button{border:0;background:var(--accent);color:white;border-radius:8px;padding:10px 15px;font:inherit;font-weight:600;cursor:pointer}button.secondary{background:#e8eef2;color:var(--ink)}
.actions{display:flex;gap:10px;justify-content:flex-end;margin-top:12px}.note{font-size:13px}.task{display:grid;grid-template-columns:1fr auto;gap:8px;padding:14px 0;border-bottom:1px solid var(--line)}.task:last-child{border:0}
.pill{font-size:12px;background:#edf3f5;padding:4px 9px;border-radius:999px;white-space:nowrap}.empty{color:var(--muted);padding:12px 0}
</style></head><body><main><header><div><h1>LunaPilot</h1><p>Local task monitor · no page content or credentials are stored by default</p></div><button class="secondary" id="refresh">Refresh</button></header>
<section class="card"><div id="metrics" class="note">Loading summary…</div></section>
<section class="card"><form id="new-task"><label for="goal">Queue a task for your active Codex session</label><textarea id="goal" maxlength="10000" required placeholder="Describe the outcome you want verified"></textarea><p class="note">This dashboard queues work only. Invoke <code>$luna-pilot</code> in Codex to execute it; irreversible actions still need your approval.</p><div class="actions"><button type="submit">Queue task</button></div></form></section>
<section class="card"><h2>Recent tasks</h2><div id="tasks" class="empty">Loading…</div></section>
<section class="card"><h2>Provider health</h2><div id="providers" class="empty">Loading…</div></section><p id="notice" role="status" class="note"></p></main>
<script>
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function load(){const [taskResponse,metricResponse,healthResponse]=await Promise.all([fetch('/api/tasks'),fetch('/api/metrics'),fetch('/api/health')]);if(!taskResponse.ok||!metricResponse.ok||!healthResponse.ok)throw Error('Could not load dashboard data');const tasks=await taskResponse.json(),metrics=await metricResponse.json(),health=await healthResponse.json();const root=document.querySelector('#tasks');root.className=tasks.length?'':'empty';root.innerHTML=tasks.length?tasks.map(t=>'<article class="task"><div><strong>'+esc(t.goal_label)+'</strong><div class="note">'+esc(t.id)+' · '+esc(t.engine||'unrouted')+' · '+esc(t.verification||'not verified')+' · '+(t.known_cost_usd===null?'cost unknown':'$'+Number(t.known_cost_usd).toFixed(4))+' · '+(t.duration_ms===null?'not timed':(t.duration_ms/1000).toFixed(1)+'s')+'</div><div class="actions" style="justify-content:flex-start"><button class="secondary" data-events="'+esc(t.id)+'">Evidence log</button>'+(t.terminal?'':'<button class="secondary" data-cancel="'+esc(t.id)+'">Cancel</button>')+'</div><div class="note" id="events-'+esc(t.id)+'"></div></div><span class="pill">'+esc(t.status)+'</span></article>').join(''):'No tasks yet.';document.querySelector('#metrics').textContent=metrics.task_count+' tasks · '+metrics.verified_tasks+' verified · $'+Number(metrics.known_cost_usd||0).toFixed(4)+' known cost · '+metrics.unknown_cost_tasks+' with unknown cost';const providerRoot=document.querySelector('#providers');providerRoot.className=health.providers.length?'':'empty';providerRoot.innerHTML=health.providers.map(p=>'<article class="task"><strong>'+esc(p.id)+'</strong><span class="pill">'+(p.available?'available':'unavailable')+' · cost '+esc(p.cost)+'</span></article>').join('')+'<p class="note">Configured MCPs: '+esc(health.mcp.map(x=>x.name+(x.enabled?' (enabled)':' (disabled)')).join(', ')||'none reported')+'</p>'}
document.querySelector('#tasks').onclick=async e=>{const cancelId=e.target.dataset.cancel,eventId=e.target.dataset.events;if(cancelId){const r=await fetch('/api/tasks/'+encodeURIComponent(cancelId)+'/cancel',{method:'POST'});const d=await r.json();document.querySelector('#notice').textContent=r.ok?'Cancellation recorded for '+d.id:d.error;await load()}else if(eventId){const r=await fetch('/api/tasks/'+encodeURIComponent(eventId)+'/events');const events=await r.json();document.querySelector('#events-'+CSS.escape(eventId)).textContent=events.map(x=>x.created_at+' · '+x.stage+' · '+x.message).join('\\n')||'No evidence events.'}};
document.querySelector('#refresh').onclick=()=>load().catch(e=>document.querySelector('#notice').textContent=e.message);
document.querySelector('#new-task').onsubmit=async e=>{e.preventDefault();const button=e.target.querySelector('button');button.disabled=true;try{const r=await fetch('/api/tasks',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({goal:document.querySelector('#goal').value})});const data=await r.json();if(!r.ok)throw Error(data.error||'Queue failed');document.querySelector('#goal').value='';document.querySelector('#notice').textContent='Queued '+data.id+' — invoke $luna-pilot in Codex to execute.';await load()}catch(e){document.querySelector('#notice').textContent=e.message}finally{button.disabled=false}};
load().catch(e=>document.querySelector('#notice').textContent=e.message);setInterval(()=>load().catch(()=>{}),5000);
</script></body></html>`;

function json(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(value));
}

function validLocalOrigin(request) {
  const host = request.headers.host || '';
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(host)) return false;
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'http:' && parsed.host === host && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

async function bodyJson(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 12_000) throw new Error('Request body too large');
  }
  return JSON.parse(body);
}

export function startDashboard(store, { port = 4317, health = { providers: [], mcp: [] } } = {}) {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url || '/', 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/') {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      response.end(html);
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/tasks') {
      json(response, 200, store.listTasks().map((task) => ({
        id: task.id, goal_label: task.goal_label, status: task.status,
        engine: task.engine, verification: task.verification, known_cost_usd: task.known_cost_usd,
        cost_status: task.cost_status, updated_at: task.updated_at,
        duration_ms: task.started_at && task.completed_at
          ? Date.parse(task.completed_at) - Date.parse(task.started_at)
          : null,
        terminal: ['BLOCKED', 'BUDGET_EXHAUSTED', 'CANCELLED', 'PARTIALLY_COMPLETED', 'COMPLETED', 'FAILED'].includes(task.status),
      })));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/metrics') {
      return json(response, 200, store.getMetrics());
    }
    if (request.method === 'GET' && url.pathname === '/api/health') {
      return json(response, 200, {
        providers: health.providers.map(({ id, available, cost }) => ({ id, available, cost })),
        mcp: health.mcp.map(({ name, enabled }) => ({ name, enabled })),
      });
    }
    const eventMatch = url.pathname.match(/^\/api\/tasks\/([a-f0-9-]+)\/events$/i);
    if (request.method === 'GET' && eventMatch) {
      if (!store.getTask(eventMatch[1])) return json(response, 404, { error: 'Task not found' });
      return json(response, 200, store.getEvents(eventMatch[1]));
    }
    if (request.method === 'POST' && url.pathname === '/api/tasks') {
      if (!validLocalOrigin(request)) return json(response, 403, { error: 'Cross-origin request rejected' });
      try {
        const body = await bodyJson(request);
        const planned = store.createTask({ goal: body.goal, sensitivity: body.sensitivity || 'personal' });
        store.transition(planned.id, 'PLANNING');
        store.transition(planned.id, 'ROUTING');
        store.transition(planned.id, 'WAITING_FOR_USER', {
          engine: 'codex-session',
          message: 'Queued in the local dashboard; invoke the Codex skill to begin.',
        });
        return json(response, 201, { id: planned.id, status: 'WAITING_FOR_USER' });
      } catch (error) {
        return json(response, 400, { error: error instanceof SyntaxError ? 'Invalid JSON body' : error.message });
      }
    }
    if (request.method === 'POST' && /^\/api\/tasks\/[a-f0-9-]+\/cancel$/i.test(url.pathname)) {
      if (!validLocalOrigin(request)) return json(response, 403, { error: 'Cross-origin request rejected' });
      const id = url.pathname.split('/')[3];
      try {
        return json(response, 200, { id, status: store.cancel(id).status });
      } catch (error) {
        return json(response, 404, { error: error.message });
      }
    }
    json(response, 404, { error: 'Not found' });
  });
  server.listen(port, '127.0.0.1');
  return server;
}
