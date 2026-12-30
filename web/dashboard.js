'use strict';

const $ = (id) => document.getElementById(id);
let apiKey = '';
let generation = 0;
let resources = [];
let pendingBooking = null;

function notice(message, error = false) {
  const box = $('notice');
  box.hidden = false;
  box.className = error ? 'notice error' : 'notice';
  box.textContent = message;
}
function setConnected(connected) {
  for (const formId of ['resource-form', 'booking-form']) {
    for (const field of $(formId).querySelectorAll('input, select, button')) field.disabled = !connected;
  }
  $('refresh').disabled = !connected;
  $('disconnect').disabled = !connected;
}
async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'X-API-Key': apiKey, ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
    cache: 'no-store',
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Request failed (' + res.status + ')');
  return data;
}
function cell(text) {
  const el = document.createElement('td');
  el.textContent = text;
  return el;
}
function render(resourceRows, bookingRows) {
  resources = resourceRows;
  $('resource-count').textContent = String(resourceRows.length);
  $('booking-count').textContent = String(bookingRows.length);
  const list = $('resources');
  const select = $('resource');
  const selected = select.value;
  list.replaceChildren();
  select.replaceChildren(new Option('Choose a resource', ''));
  for (const r of resourceRows) {
    const li = document.createElement('li');
    const title = document.createElement('strong');
    title.textContent = r.name;
    const detail = document.createElement('small');
    detail.textContent = r.id;
    li.append(title, detail); list.append(li);
    select.append(new Option(r.name, r.id));
  }
  if (resources.some(r => r.id === selected)) select.value = selected;
  if (!resources.length) {
    const empty = document.createElement('li'); empty.className = 'empty';
    empty.textContent = 'No resources yet. Create the first one.';
    list.append(empty);
  }
  const tbody = $('bookings'); tbody.replaceChildren();
  const names = new Map(resources.map(r => [r.id, r.name]));
  for (const booking of bookingRows) {
    const tr = document.createElement('tr');
    tr.append(cell(names.get(booking.resourceId) || booking.resourceId), cell(new Date(booking.startsAt).toLocaleString()), cell(new Date(booking.endsAt).toLocaleString()), cell(booking.id));
    tbody.append(tr);
  }
  if (!bookingRows.length) {
    const tr = document.createElement('tr'); const td = cell('No bookings yet.');
    td.colSpan = 4; td.className = 'empty';
    tr.append(td); tbody.append(tr);
  }
}
async function refresh(expected = generation) {
  const [resourceRows, bookingRows] = await Promise.all([api('/v1/resources'), api('/v1/bookings')]);
  if (expected === generation) render(resourceRows, bookingRows);
}
function clearWorkspace() {
  generation++;
  apiKey = '';
  pendingBooking = null;
  $('api-key').value = '';
  render([], []);
  $('resource-count').textContent = '—';
  $('booking-count').textContent = '—';
  setConnected(false);
}
$('timezone').textContent = Intl.DateTimeFormat().resolvedOptions().timeZone;
fetch('/health/ready', { cache: 'no-store' }).then(res => {
  $('health').textContent = res.ok ? '● Service ready' : '● Dependencies unavailable';
  $('health').classList.toggle('ready', res.ok);
}).catch(() => { $('health').textContent = '● Service unavailable'; });

$('connect-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const key = $('api-key').value.trim();
  clearWorkspace();
  apiKey = key;
  const expected = generation;
  try {
    await refresh(expected);
    if (expected !== generation) return;
    setConnected(true);
    notice('Connected. Only data for this tenant is displayed.');
  } catch (error) {
    if (expected !== generation) return;
    clearWorkspace();
    notice(error.message, true);
  }
});
$('disconnect').addEventListener('click', () => {
  clearWorkspace();
  notice('Disconnected from workspace.');
});
$('refresh').addEventListener('click', async () => {
  const expected = generation;
  try { await refresh(expected); if (expected === generation) notice('Workspace refreshed.'); }
  catch (error) { if (expected === generation) notice(error.message, true); }
});
$('resource-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const expected = generation;
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  try {
    await api('/v1/resources', { method: 'POST', body: JSON.stringify({ name: $('resource-name').value }) });
    if (expected !== generation) return;
    $('resource-name').value = '';
    notice('Resource created.');
    await refresh(expected);
  } catch (error) { if (expected === generation) notice(error.message, true); }
  finally { if (expected === generation) button.disabled = false; }
});
$('booking-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const expected = generation;
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  try {
    const start = new Date($('start').value);
    const end = new Date($('end').value);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) throw new Error('Choose a valid start and end time.');
    const body = JSON.stringify({resourceId:$('resource').value, startsAt:start.toISOString(), endsAt:end.toISOString()});
    // Retry an unchanged request with its original key if the network fails.
    if (!pendingBooking || pendingBooking.body !== body) pendingBooking = { body, key: crypto.randomUUID() };
    const booked = await api('/v1/bookings', { method:'POST', body, headers:{'Idempotency-Key':pendingBooking.key} });
    if (expected !== generation) return;
    pendingBooking = null;
    notice('Reservation confirmed: ' + booked.id);
    await refresh(expected);
  } catch (error) { if (expected === generation) notice(error.message,true); }
  finally { if (expected === generation) button.disabled = false; }
});
