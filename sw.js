// sw.js — офлайн-режим для «ReceiptOtrYAd» (DgrD otrYAd)
// При каждом деплое новой версии увеличивайте номер в CACHE_NAME.
const CACHE_NAME = 'cheki-2.6.1';   // = APP_VERSION в index.html — меняется с каждым релизом
const ASSETS = ['./', './index.html', './manifest.json', './icon.svg', './icon-192.png', './icon-512.png', './icon-maskable-192.png', './icon-maskable-512.png', './apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(ASSETS)).then(() => self.skipWaiting()));
});

// удаляем кэши старых версий
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/* ---------- Web Share Target (v2.2) ----------
   Android / Chrome: «Поделиться» → «ReceiptOtrYAd». Браузер шлёт POST multipart на ./share-target.
   Сохраняем файлы в IndexedDB «inbox» и открываем приложение — оно сразу запускает распознавание. */
const SHARE_ACCEPT = /^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/i;
function idbPutInbox(entry){
  return new Promise((res, rej) => {
    const rq = indexedDB.open('cheki-files', 2);
    rq.onupgradeneeded = () => { const db = rq.result; for(const n of ['files','meta','inbox']) if(!db.objectStoreNames.contains(n)) db.createObjectStore(n); };
    rq.onerror = () => rej(rq.error);
    rq.onsuccess = () => { const t = rq.result.transaction('inbox', 'readwrite'); t.objectStore('inbox').put(entry, entry.id); t.oncomplete = () => res(); t.onerror = () => rej(t.error); };
  });
}
async function handleShareTarget(request){
  const base = new URL('./', self.registration.scope).href;
  try{
    const fd = await request.formData();
    const hint = {title: fd.get('title') || null, text: fd.get('text') || null, url: fd.get('url') || null};
    const files = fd.getAll('files').filter(f => f && typeof f === 'object' && f.size > 0);
    let n = 0;
    for(const f of files){
      const type = f.type || (/\.pdf$/i.test(f.name||'') ? 'application/pdf' : '');
      if(type && !SHARE_ACCEPT.test(type)) continue;
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      await idbPutInbox({id, name: f.name || 'file', type, blob: f, hint, via: 'share-target', addedAt: Date.now() + n});
      n++;
    }
    if(!n) return Response.redirect(base + '?share-error=' + encodeURIComponent(files.length ? 'формат не поддерживается' : 'файл не получен'), 303);
    const all = await clients.matchAll({type:'window', includeUncontrolled:true});
    all.forEach(c => c.postMessage({type:'share-received'}));
    return Response.redirect(base + '?share=' + n, 303);
  }catch(err){
    return Response.redirect(base + '?share-error=' + encodeURIComponent(String(err && err.message || err)), 303);
  }
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method === 'POST' && new URL(req.url).pathname.endsWith('/share-target')) { e.respondWith(handleShareTarget(req)); return; }
  // запросы к Gemini / Claude (POST, другой домен) идут в сеть напрямую, не кэшируются
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  // страница: сначала сеть (чтобы получать обновления), без сети — из кэша
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then(res => { const copy = res.clone(); caches.open(CACHE_NAME).then(c => c.put('./index.html', copy)); return res; })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  // иконки и манифест: из кэша, в фоне обновляем
  e.respondWith(
    caches.match(req).then(cached => {
      const net = fetch(req).then(res => { if (res.ok) { const copy = res.clone(); caches.open(CACHE_NAME).then(c => c.put(req, copy)); } return res; }).catch(() => cached);
      return cached || net;
    })
  );
});

/* ---------- напоминания о возврате (v2.1) ----------
   Страница кладёт список сроков в IndexedDB (cheki-files / meta / deadlines).
   Где браузер поддерживает Periodic Background Sync (Chrome на Android, установленное приложение),
   SW раз в ~12 часов проверяет сроки и показывает уведомление за 2 дня до конца возврата. */
function idbMeta(mode, fn){
  return new Promise((res, rej) => {
    const rq = indexedDB.open('cheki-files', 2);
    rq.onupgradeneeded = () => { const db = rq.result; for(const n of ['files','meta','inbox']) if(!db.objectStoreNames.contains(n)) db.createObjectStore(n); };
    rq.onerror = () => rej(rq.error);
    rq.onsuccess = () => { const t = rq.result.transaction('meta', mode); const r = fn(t.objectStore('meta')); t.oncomplete = () => res(r && r.result); t.onerror = () => rej(t.error); };
  });
}
const isoToday = () => { const d = new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); };
const daysTo = iso => { const [y,m,d] = iso.split('-').map(Number); const t = new Date(); t.setHours(0,0,0,0); return Math.round((new Date(y,m-1,d) - t)/864e5); };
async function checkDeadlines(){
  const data = await idbMeta('readonly', s => s.get('deadlines')).catch(() => null);
  if(!data || !Array.isArray(data.list)) return;
  const swSent = (await idbMeta('readonly', s => s.get('swSent')).catch(() => null)) || {};
  const sent = new Set([...(data.sent||[]), ...Object.keys(swSent)]);
  const today = isoToday();
  for(const x of data.list){
    if(x.due < today || sent.has(x.k)) continue;
    const n = daysTo(x.due); if(n > 2) continue;
    const body = n <= 0 ? `Сегодня последний день, чтобы вернуть «${x.name}» в ${x.store}`
               : `${n===1?'Остался 1 день':'Осталось '+n+' дня'}, чтобы вернуть «${x.name}» в ${x.store}`;
    await self.registration.showNotification('Срок возврата', {body, tag:'ret-'+x.k, icon:'icon-192.png', badge:'icon-192.png', data:{url:'./#returns'}});
    swSent[x.k] = Date.now();
  }
  await idbMeta('readwrite', s => s.put(swSent, 'swSent')).catch(() => {});
}
self.addEventListener('periodicsync', e => { if(e.tag === 'cheki-returns') e.waitUntil(checkDeadlines()); });

// тап по уведомлению — открываем приложение на экране «Возвраты и гарантии»
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const all = await clients.matchAll({type:'window', includeUncontrolled:true});
    for(const c of all){ if('focus' in c){ await c.focus(); c.postMessage({type:'open-returns'}); return; } }
    if(clients.openWindow) await clients.openWindow('./#returns');
  })());
});
