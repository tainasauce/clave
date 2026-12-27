// Robô de avisos do Clave: roda no GitHub a cada 15 minutos.
// Olha o que mudou no Firestore desde a última vez, grava o aviso no sininho
// (avisos/feed) e manda a notificação para quem ativou no celular (push/{uid}).
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import webpush from 'web-push';

const sa = JSON.parse(process.env.FIREBASE_SA || '{}');
if (!sa.project_id) { console.error('Falta o segredo FIREBASE_SA no GitHub.'); process.exit(1); }
initializeApp({ credential: cert(sa) });
const db = getFirestore();

const TZ = 'America/Sao_Paulo';
const diaSP = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const horaSP = () => +new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false }).format(new Date());
const maisDias = (s, n) => { const d = new Date(s + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const ddmm = s => s ? s.slice(8, 10) + '/' + s.slice(5, 7) : '';
const semana = s => { try { return new Date(s + 'T12:00:00Z').toLocaleDateString('pt-BR', { weekday: 'long', timeZone: 'UTC' }); } catch { return ''; } };

// Padrão de cada tipo (o que a pessoa não mexeu em Conta)
const PADRAO = { dias3: true, hoje: true, culto: true, sug: true, entrou: true, musica: false, pedido: true };

const hoje = diaSP(), em3 = maisDias(hoje, 3), agora = Date.now();
const estRef = db.doc('avisos/estado'), feedRef = db.doc('avisos/feed'), chRef = db.doc('avisos/chaves');

// Chaves das notificações (VAPID): criadas uma vez; a pública vai para config/clave
let ch = (await chRef.get()).data();
if (!ch || !ch.pub) {
  const k = webpush.generateVAPIDKeys();
  ch = { pub: k.publicKey, priv: k.privateKey, at: agora };
  await chRef.set(ch);
}
await db.doc('config/clave').set({ vapid: ch.pub }, { merge: true });
webpush.setVapidDetails('https://tainasauce.github.io/clave/', ch.pub, ch.priv);

let est = (await estRef.get()).data();
const ids = q => q.docs.map(d => d.id);

// Primeira vez: só anota o que já existe, sem avisar nada
if (!est || !est.init) {
  const [so, cu, sg, pe] = await Promise.all(['songs', 'cultos', 'sugestoes', 'pedidos'].map(c => db.collection(c).get()));
  const votados = {};
  for (const d of cu.docs) votados[d.id] = d.data().votados || [];
  await estRef.set({
    init: true, last: agora,
    songs: ids(so), cultos: ids(cu), pedidos: ids(pe),
    sugs: sg.docs.map(d => d.id + ':' + d.data().songId),
    votados, lembretes: {}
  });
  console.log('Primeira rodada: estado anotado, nada enviado.');
  process.exit(0);
}

const desde = (est.last || agora) - 30 * 60 * 1000; // 30 min de folga
const known = { songs: new Set(est.songs || []), cultos: new Set(est.cultos || []), sugs: new Set(est.sugs || []), pedidos: new Set(est.pedidos || []) };
const votados = est.votados || {}, lembretes = est.lembretes || {};

const [soQ, cuQ, sgQ, peQ, lemQ] = await Promise.all([
  db.collection('songs').where('updatedAt', '>', desde).get(),
  db.collection('cultos').where('updatedAt', '>', desde).get(),
  db.collection('sugestoes').where('at', '>', desde).get(),
  db.collection('pedidos').where('at', '>', desde).get(),
  db.collection('cultos').where('date', 'in', [hoje, em3]).get(),
]);

let membros = null;
const nomeDe = async uid => {
  if (!uid) return 'Alguém';
  if (!membros) { membros = {}; (await db.collection('membros').get()).docs.forEach(d => membros[d.id] = d.data()); }
  const n = (membros[uid] && membros[uid].nome) || '';
  return n.trim().split(/\s+/)[0] || 'Alguém';
};
const cultoCache = {};
const cultoDe = async id => { if (!(id in cultoCache)) { const s = await db.doc('cultos/' + id).get(); cultoCache[id] = s.exists ? s.data() : null; } return cultoCache[id]; };
const songCache = {};
const tituloDe = async id => { if (!(id in songCache)) { const s = await db.doc('songs/' + id).get(); songCache[id] = s.exists ? (s.data().title || 'uma música') : 'uma música'; } return songCache[id]; };

const ev = []; // {tipo,t,b,culto?,musica?,ator?,dev?}

// Músicas novas (juntas num aviso só se forem várias)
const novas = [];
for (const d of soQ.docs) { if (known.songs.has(d.id)) continue; known.songs.add(d.id); novas.push({ id: d.id, ...d.data() }); }
if (novas.length === 1) {
  const s = novas[0]; songCache[s.id] = s.title;
  ev.push({ tipo: 'musica', t: '🎵 Música nova', b: `${await nomeDe(s.updatedBy)} adicionou ${s.title || 'uma música'}`, musica: s.id, ator: s.updatedBy || null });
} else if (novas.length > 1) {
  const atores = [...new Set(novas.map(s => s.updatedBy))];
  const quem = atores.length === 1 ? await nomeDe(atores[0]) + ' adicionou' : 'Chegaram';
  ev.push({ tipo: 'musica', t: `🎵 ${novas.length} músicas novas`, b: `${quem}: ${novas.slice(0, 4).map(s => s.title).join(', ')}${novas.length > 4 ? '…' : ''}`, ator: atores.length === 1 ? atores[0] : null });
}

// Cultos novos e sugestões que ganharam a votação
for (const d of cuQ.docs) {
  const c = d.data(); cultoCache[d.id] = c;
  if (!known.cultos.has(d.id)) {
    if (agora - (c.updatedAt || 0) < 10 * 60 * 1000) continue; // espera o nome e a data ficarem prontos
    known.cultos.add(d.id); votados[d.id] = c.votados || [];
    if (c.date && c.date >= hoje) ev.push({ tipo: 'culto', t: '📅 Culto novo', b: `${await nomeDe(c.criadoPor)} criou o ${c.name || 'culto'} (${ddmm(c.date)})`, culto: d.id, ator: c.criadoPor || null });
    continue;
  }
  const antes = new Set(votados[d.id] || []);
  for (const sid of (c.votados || [])) {
    if (antes.has(sid)) continue;
    if (c.date && c.date >= hoje) ev.push({ tipo: 'entrou', t: '✅ Entrou no culto', b: `${await tituloDe(sid)} ganhou a votação e entrou no ${c.name || 'culto'}`, culto: d.id });
  }
  votados[d.id] = c.votados || [];
}

// Sugestões novas
for (const d of sgQ.docs) {
  const x = d.data(), k = d.id + ':' + x.songId;
  if (known.sugs.has(k)) continue; known.sugs.add(k);
  const c = await cultoDe(x.cultoId); if (!c || (c.date && c.date < hoje)) continue;
  ev.push({ tipo: 'sug', t: '💡 Sugestão nova', b: `${x.nome || await nomeDe(x.uid)} sugeriu ${await tituloDe(x.songId)} pro ${c.name || 'culto'}. Vota lá ❤`, culto: x.cultoId, ator: x.uid });
}

// Pedidos de acesso (só para a dev)
for (const d of peQ.docs) {
  if (known.pedidos.has(d.id)) continue; known.pedidos.add(d.id);
  ev.push({ tipo: 'pedido', t: '🙋 Pedido de acesso', b: `${d.data().nome || 'Alguém'} pediu pra entrar no Clave`, dev: true, ator: d.id });
}

// Lembretes: 3 dias antes (a partir das 9h) e no dia (a partir das 7h)
const h = horaSP();
for (const d of lemQ.docs) {
  const c = d.data(), n = (c.items || []).length;
  if (c.date === em3 && h >= 9 && !lembretes[d.id + '_3d']) {
    lembretes[d.id + '_3d'] = agora;
    ev.push({ tipo: 'dias3', t: '⏰ Culto em 3 dias', b: `${c.name || 'Culto'} é ${semana(c.date)} (${ddmm(c.date)}). ${n ? n + (n === 1 ? ' música escolhida' : ' músicas escolhidas') : 'Ainda sem músicas, que tal sugerir?'}`, culto: d.id });
  }
  if (c.date === hoje && h >= 7 && !lembretes[d.id + '_hoje']) {
    lembretes[d.id + '_hoje'] = agora;
    ev.push({ tipo: 'hoje', t: '🙌 Culto hoje!', b: `${c.name || 'Culto'}: confira as músicas e os tons`, culto: d.id });
  }
}
for (const k of Object.keys(lembretes)) if (agora - lembretes[k] > 30 * 864e5) delete lembretes[k];

const estadoNovo = {
  init: true, last: agora,
  songs: [...known.songs], cultos: [...known.cultos], pedidos: [...known.pedidos].slice(-300),
  sugs: [...known.sugs].slice(-500), votados, lembretes
};
// Grava o estado ANTES de enviar: se o robô cair no meio, a próxima rodada não duplica avisos
await estRef.set(estadoNovo);

// Grava o sininho e manda as notificações
if (ev.length) {
  const feed = ((await feedRef.get()).data() || {}).itens || [];
  const itens = ev.map((e, i) => ({ id: agora.toString(36) + i, at: agora + i, ...e }));
  await feedRef.set({ itens: [...itens.reverse(), ...feed].slice(0, 40), at: agora });

  if (!membros) { membros = {}; (await db.collection('membros').get()).docs.forEach(d => membros[d.id] = d.data()); }
  const pushes = await db.collection('push').get();
  let ok = 0, falhas = 0;
  for (const pd of pushes.docs) {
    const uid = pd.id, p = pd.data(), m = membros[uid];
    if (!m) continue;
    const prefs = { ...PADRAO, ...(p.prefs || {}) };
    let subs = p.subs || [];
    const mortos = new Set();
    for (const e of itens) {
      if (e.ator && e.ator === uid) continue;
      if (e.dev && m.papel !== 'dev') continue;
      if (!prefs[e.tipo]) continue;
      const url = './' + (e.culto ? '#culto=' + e.culto : e.musica ? '#musica=' + e.musica : '#avisos');
      const payload = JSON.stringify({ title: e.t, body: e.b, url, tag: e.id });
      for (const s of subs) {
        if (mortos.has(s.endpoint)) continue;
        try { await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, { TTL: 86400 }); ok++; }
        catch (err) { falhas++; if (err.statusCode === 404 || err.statusCode === 410) mortos.add(s.endpoint); else console.log('falha', err.statusCode || err.message); }
      }
    }
    if (mortos.size) await pd.ref.set({ subs: subs.filter(s => !mortos.has(s.endpoint)) }, { merge: true });
  }
  console.log(`${ev.length} avisos, ${ok} notificações enviadas, ${falhas} falhas.`);
} else console.log('Nada novo.');

