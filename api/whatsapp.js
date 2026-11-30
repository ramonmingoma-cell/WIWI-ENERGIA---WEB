// Agente "Wi" por WhatsApp (API de WhatsApp Cloud de Meta).
// Meta llama a esta dirección (webhook) cada vez que alguien escribe al número de WIWI.
// URL de devolución de llamada en Meta: https://wiwienergia.es/api/whatsapp
//
// Variables de entorno en Vercel:
//   WHATSAPP_VERIFY_TOKEN -> texto inventado; el mismo que pongas en "Token de verificación" en Meta
//   WHATSAPP_TOKEN        -> token de acceso de la API de WhatsApp (Meta)
//   WHATSAPP_APP_SECRET   -> (recomendado) "Clave secreta de la app" (Configuración de la app > Básica)
//   ANTHROPIC_API_KEY, RESEND_API_KEY, EMAIL_DESTINO, EMAIL_FROM -> las mismas que el chat web

import crypto from 'node:crypto';
import { INTRO, QUE_HACE, LIMITES } from '../lib/conocimiento.js';

const MODELO = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
const GRAPH = 'https://graph.facebook.com/v21.0';
const MAX_MENSAJES = 20;

const SISTEMA = `${INTRO}

Estás atendiendo por WHATSAPP. Ya tienes el número de teléfono del cliente: no se lo pidas.

${QUE_HACE}

TU OBJETIVO EN WHATSAPP
1. Resolver dudas con respuestas cortas y claras.
2. Pedir (sin presionar) que envíe aquí mismo una foto o el PDF de su última factura de la luz y/o del gas natural, con todas las páginas (si tiene las dos, una de cada). Cuando la envíe, el sistema la recibe automáticamente y te avisa.
3. Si quiere que le llame un asesor (o hablar con una persona), pide en uno o dos mensajes: nombre (o negocio), población, si es casa o negocio, si quiere revisar luz, gas natural o ambos, y qué día y franja le va mejor. Después pregunta de forma explícita: "¿Nos autorizas a llamarte a este número para explicarte tu estudio y ofertas de luz y gas? Tus datos solo se usarán para esto y puedes ejercer tus derechos en wiwienergia@gmail.com." Solo si responde que sí claramente, usa registrar_llamada con consentimiento_llamada = true.
4. Pregunta aparte, sin insistir, si quiere recibir en el futuro otras ofertas de WIWI. Si no responde, es false.
- Usa registrar_llamada una sola vez por cliente. Después confirma que un asesor le llamará.

${LIMITES}
- En WhatsApp no uses markdown con almohadillas ni tablas. Para resaltar, usa *asteriscos*.`;

const HERRAMIENTAS = [{
  name: 'registrar_llamada',
  description: 'Registra que el cliente pide que un asesor le llame. Solo con autorización expresa.',
  input_schema: {
    type: 'object',
    properties: {
      nombre: { type: 'string' }, poblacion: { type: 'string' },
      tipo_cliente: { type: 'string', description: 'Casa o tipo de negocio' },
      suministro: { type: 'string', description: 'Luz, Gas natural o Luz y gas natural' },
      dia_y_franja: { type: 'string' },
      consentimiento_llamada: { type: 'boolean' },
      consentimiento_ofertas: { type: 'boolean' },
      resumen: { type: 'string' }
    },
    required: ['nombre', 'consentimiento_llamada', 'consentimiento_ofertas', 'resumen']
  }
}];

// Memoria de conversaciones (mejor esfuerzo: se pierde si Vercel reinicia la función)
const conversaciones = new Map();   // teléfono -> [{role, content}]
const vistos = new Set();           // ids de mensajes ya procesados (Meta a veces repite)
let ultimoAviso = 0;
async function avisarError(etapa, detalle) {
  console.error('WhatsApp [' + etapa + ']: ' + detalle);
  if (Date.now() - ultimoAviso < 5 * 60_000) return;   // como mucho un aviso cada 5 min
  ultimoAviso = Date.now();
  try { await correo('⚠️ Error en el WhatsApp de WIWI (' + etapa + ')', '<p>Etapa: <b>' + esc(etapa) + '</b></p><p>Detalle: ' + esc(detalle) + '</p><p>' + fecha() + '</p>'); } catch {}
}
const esc = s => String(s ?? '').replace(/[<>&"]/g, '').slice(0, 500);
const fecha = () => new Date().toLocaleString('es-ES', { timeZone: 'Europe/Madrid' });

async function leerCuerpo(req) {
  const trozos = [];
  for await (const t of req) trozos.push(typeof t === 'string' ? Buffer.from(t) : t);
  return Buffer.concat(trozos);
}

function firmaValida(raw, cabecera) {
  const secreto = process.env.WHATSAPP_APP_SECRET;
  if (!secreto) return true;   // sin secreto configurado no se comprueba
  if (!cabecera) return false;
  const esperada = 'sha256=' + crypto.createHmac('sha256', secreto).update(raw).digest('hex');
  const a = Buffer.from(esperada), b = Buffer.from(String(cabecera));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function enviarWhatsApp(phoneId, para, texto) {
  const r = await fetch(`${GRAPH}/${phoneId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: para, type: 'text', text: { body: texto.slice(0, 4000) } })
  });
  if (!r.ok) await avisarError('enviar respuesta', r.status + ': ' + (await r.text()).slice(0, 300));
}

async function correo(asunto, html, adjuntos) {
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_DESTINO) { console.error('WhatsApp: faltan RESEND_API_KEY o EMAIL_DESTINO'); return false; }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.EMAIL_FROM || 'WIWI Energía <onboarding@resend.dev>', to: [process.env.EMAIL_DESTINO],
      subject: asunto, html, ...(adjuntos ? { attachments: adjuntos } : {}) })
  });
  if (!r.ok) console.error('WhatsApp: Resend ' + r.status + ': ' + (await r.text()).slice(0, 300));
  return r.ok;
}

async function descargarMedio(id) {
  const h = { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` };
  const info = await (await fetch(`${GRAPH}/${id}`, { headers: h })).json();
  if (!info.url) throw new Error('sin url de medio');
  const r = await fetch(info.url, { headers: h });
  if (!r.ok) throw new Error('descarga ' + r.status);
  return { datos: Buffer.from(await r.arrayBuffer()), tipo: info.mime_type || '' };
}

async function preguntarAClaude(mensajes) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODELO, max_tokens: 500, system: SISTEMA, tools: HERRAMIENTAS, messages: mensajes })
  });
  if (!r.ok) throw new Error('Anthropic ' + r.status + ': ' + (await r.text()).slice(0, 300));
  return r.json();
}

// Conversación con la IA, con la herramienta de registrar llamada
async function responder(tel, nombrePerfil, textoCliente) {
  const hist = (conversaciones.get(tel) || []).slice(-MAX_MENSAJES);
  hist.push({ role: 'user', content: textoCliente.slice(0, 1500) });
  while (hist.length && hist[0].role !== 'user') hist.shift();
  let mensajes = hist;
  for (let vuelta = 0; vuelta < 3; vuelta++) {
    const resp = await preguntarAClaude(mensajes);
    const usos = resp.content.filter(b => b.type === 'tool_use');
    if (!usos.length) {
      const texto = resp.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim() || 'Perdona, ¿me lo repites?';
      conversaciones.set(tel, [...hist, { role: 'assistant', content: texto }].slice(-MAX_MENSAJES));
      return texto;
    }
    const resultados = [];
    for (const u of usos) {
      let res = 'Herramienta desconocida';
      if (u.name === 'registrar_llamada') {
        const c = u.input || {};
        if (!c.consentimiento_llamada) res = 'No registrado: falta la autorización expresa para llamar.';
        else {
          const ok = await correo(`Llamar a ${esc(c.nombre)} – ${esc(c.poblacion) || 'sin población'} (WhatsApp)`,
            `<p><b>Nueva solicitud de llamada por WhatsApp</b></p>
<p>Nombre: ${esc(c.nombre)} (perfil WhatsApp: ${esc(nombrePerfil) || '-'})<br>Teléfono: +${esc(tel)}<br>
Población: ${esc(c.poblacion) || '-'}<br>Tipo de cliente: ${esc(c.tipo_cliente) || '-'}<br>Quiere revisar: ${esc(c.suministro) || '-'}<br>Cuándo llamar: ${esc(c.dia_y_franja) || '-'}</p>
<p>Resumen: ${esc(c.resumen)}</p>
<p><b>Consentimientos (${fecha()})</b><br>Autoriza la llamada: SÍ<br>Acepta futuras ofertas de WIWI: ${c.consentimiento_ofertas ? 'SÍ' : 'NO'}</p>`);
          res = ok ? 'Registrado. Un asesor llamará al cliente.' : 'Error al registrar. Pide que escriba a wiwienergia@gmail.com.';
        }
      }
      resultados.push({ type: 'tool_result', tool_use_id: u.id, content: res });
    }
    mensajes = [...mensajes, { role: 'assistant', content: resp.content }, { role: 'user', content: resultados }];
  }
  return 'Gracias, lo tengo todo. Un asesor se pondrá en contacto contigo.';
}

async function procesarMensaje(m, phoneId, nombrePerfil) {
  const tel = m.from;
  if (m.type === 'text') {
    return enviarWhatsApp(phoneId, tel, await responder(tel, nombrePerfil, m.text?.body || ''));
  }
  if (m.type === 'image' || m.type === 'document') {
    const medio = m.image || m.document;
    try {
      const { datos, tipo } = await descargarMedio(medio.id);
      if (datos.length > 9e6) throw new Error('archivo demasiado grande');
      const ext = tipo.includes('pdf') ? 'pdf' : tipo.includes('png') ? 'png' : 'jpg';
      const nombreArch = medio.filename || `factura-whatsapp-${tel}.${ext}`;
      const ok = await correo(`Nueva factura por WhatsApp: ${esc(nombrePerfil) || '+' + tel}`,
        `<p><b>Factura recibida por WhatsApp</b></p><p>Teléfono: +${esc(tel)}<br>Nombre de perfil: ${esc(nombrePerfil) || '-'}<br>Recibida: ${fecha()}</p>
<p>${esc(medio.caption) || ''}</p><p>El cliente la ha enviado por iniciativa propia a través del WhatsApp de WIWI.</p>`,
        [{ filename: esc(nombreArch), content: datos.toString('base64') }]);
      const texto = ok
        ? '¡Recibida! 📄 Gracias. Si tu factura tiene más páginas, envíalas también. La estudiamos y te contactamos en 24-48 h. ¿Quieres que un asesor te llame para explicarte el resultado?'
        : 'Perdona, no he podido guardar tu factura. ¿Puedes intentarlo de nuevo o subirla en wiwienergia.es?';
      const h = conversaciones.get(tel) || [];
      conversaciones.set(tel, [...h, { role: 'user', content: '[El cliente ha enviado su factura]' }, { role: 'assistant', content: texto }].slice(-MAX_MENSAJES));
      return enviarWhatsApp(phoneId, tel, texto);
    } catch (e) {
      await avisarError('factura', e.message);
      return enviarWhatsApp(phoneId, tel, 'Perdona, no he podido abrir el archivo. Prueba a enviarlo de nuevo como foto o PDF, o súbelo en wiwienergia.es.');
    }
  }
  if (m.type === 'audio') return enviarWhatsApp(phoneId, tel, 'De momento no puedo escuchar audios 🙏 ¿Me lo escribes en un mensaje?');
  return enviarWhatsApp(phoneId, tel, 'Gracias. Por ahora puedo leer mensajes de texto, fotos y PDF. ¿En qué te ayudo?');
}

export default async function handler(req, res) {
  // 1) Verificación del webhook (Meta, una sola vez al configurarlo)
  if (req.method === 'GET') {
    const q = req.query || {};
    if (q['hub.mode'] === 'subscribe' && process.env.WHATSAPP_VERIFY_TOKEN && q['hub.verify_token'] === process.env.WHATSAPP_VERIFY_TOKEN)
      return res.status(200).send(String(q['hub.challenge'] || ''));
    // Herramienta de ayuda: suscribir la cuenta de WhatsApp (WABA) a la app y ver su estado
    // /api/whatsapp?accion=suscribir&clave=<WHATSAPP_VERIFY_TOKEN>&waba=<id de la cuenta>
    if (q.accion === 'suscribir' && process.env.WHATSAPP_VERIFY_TOKEN && q.clave === process.env.WHATSAPP_VERIFY_TOKEN && /^\d+$/.test(String(q.waba || ''))) {
      const h = { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` };
      const sus = await (await fetch(`${GRAPH}/${q.waba}/subscribed_apps`, { method: 'POST', headers: h })).json().catch(e => ({ error: e.message }));
      const estado = await (await fetch(`${GRAPH}/${q.waba}/subscribed_apps`, { headers: h })).json().catch(e => ({ error: e.message }));
      const ok = sus.success === true;
      return res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8').send(
        `<meta name="viewport" content="width=device-width"><div style="font:18px Arial;padding:24px"><h2>${ok ? '✅ Suscripción hecha' : '❌ No se pudo suscribir'}</h2>` +
        `<pre style="white-space:pre-wrap;font-size:13px">${esc(JSON.stringify({ suscribir: sus, apps_suscritas: estado }, null, 1)).replace(/,/g, ',\n')}</pre></div>`);
    }
    return res.status(403).send('Token de verificación incorrecto');
  }
  if (req.method !== 'POST') return res.status(405).end();
  if (!process.env.WHATSAPP_TOKEN || !process.env.ANTHROPIC_API_KEY) await avisarError('configuración', 'Falta WHATSAPP_TOKEN o ANTHROPIC_API_KEY en Vercel');
  console.log('WhatsApp: llamada recibida de Meta');

  // 2) Mensajes entrantes
  let cuerpo;
  try {
    const raw = await leerCuerpo(req);
    if (!firmaValida(raw, req.headers['x-hub-signature-256'])) { await avisarError('firma', 'Firma no válida (revisa WHATSAPP_APP_SECRET)'); return res.status(401).end(); }
    cuerpo = raw.length ? JSON.parse(raw.toString('utf8')) : (req.body && typeof req.body === 'object' ? req.body : {});
  } catch (e) {
    console.error('WhatsApp: cuerpo ilegible ' + e.message);
    return res.status(200).end();
  }

  const tareas = [];
  for (const entrada of cuerpo.entry || []) for (const cambio of entrada.changes || []) {
    const v = cambio.value || {};
    const phoneId = v.metadata?.phone_number_id;
    const perfil = v.contacts?.[0]?.profile?.name || '';
    for (const m of v.messages || []) {
      if (!phoneId || vistos.has(m.id)) continue;
      vistos.add(m.id); if (vistos.size > 2000) vistos.clear();
      tareas.push(procesarMensaje(m, phoneId, perfil).catch(e => avisarError('procesar mensaje', e.message)));
    }
  }
  await Promise.all(tareas);
  return res.status(200).end();
}
