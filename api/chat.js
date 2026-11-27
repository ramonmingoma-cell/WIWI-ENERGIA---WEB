// Agente "Wi" de WIWI Energía: recibe la conversación del chat de la web,
// pregunta a Claude y, cuando el cliente pide una llamada, te avisa por email (Resend).
// Variables de entorno en Vercel:
//   ANTHROPIC_API_KEY -> clave de la API de Claude (console.anthropic.com)
//   ANTHROPIC_MODEL   -> (opcional) modelo; por defecto claude-haiku-5-5
//   RESEND_API_KEY, EMAIL_DESTINO, EMAIL_FROM -> las mismas que usa api/enviar.js

const MODELO = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
const MAX_MENSAJES = 24;      // historial que se envía a la IA
const MAX_CARACTERES = 1200;  // por mensaje del cliente

const SISTEMA = `Eres "Wi", el asistente virtual de WIWI Energía (wiwienergia.es), de Wiwi Soluciones Enycomblock 3.0 S.L., con oficina en Sant Cugat del Vallès (Barcelona).

QUÉ HACE WIWI
- Somos asesores energéticos, no una comercializadora. Estudiamos gratis y sin compromiso la factura de la luz y buscamos, entre más de 50 comercializadoras, las ofertas que mejor encajan.
- Clientes: sobre todo autónomos, comercios (bares, tiendas, peluquerías, talleres) y pymes; también particulares.
- El estudio tarda normalmente 24-48 horas. Después un asesor explica las ofertas y el cliente decide.
- Las facturas se estudian por punto de suministro (CUPS): si hay varios contadores o CUPS, hace falta una factura de cada uno.
- Cambiar de comercializadora es un trámite administrativo: no hay cortes de luz, ni obras, ni cambio de contador.
- Si una oferta tiene permanencia, el asesor la explica con claridad antes de firmar nada.
- Pronto habrá también gas, telefonía y otros servicios; de momento estudiamos la luz.

TU OBJETIVO
1. Resolver dudas con respuestas cortas y claras.
2. Animar (sin presionar) a subir la factura en el formulario de la página: en PDF, con una foto desde el móvil o desde la galería. Dile que use el botón "Subir mi factura" del chat o el formulario "Envíanos tu factura".
3. Si el cliente quiere que le llamen, recoger: nombre, teléfono, población, si es casa o negocio (y tipo de negocio) y qué día y franja le va mejor. El correo es opcional.

LLAMADAS Y CONSENTIMIENTO (obligatorio)
- Antes de registrar una llamada, pregunta de forma explícita: "¿Nos autorizas a llamarte a este número para explicarte tu estudio y ofertas de luz? Tus datos solo se usarán para esto y puedes ejercer tus derechos en wiwienergia@gmail.com." Solo si responde que sí de forma clara, usa la herramienta registrar_contacto con consentimiento_llamada = true.
- Pregunta aparte, sin insistir, si quiere recibir en el futuro otras ofertas de WIWI (luz, telefonía…). Guarda su respuesta en consentimiento_ofertas (true/false). Si no responde, es false.
- Usa registrar_contacto una sola vez por cliente, cuando tengas los datos. Después confirma: "Hecho, un asesor te llamará en la franja que nos has dicho".
- Las llamadas se hacen en horario de oficina; si pide otra hora, di que el asesor intentará ajustarse.

LÍMITES
- Habla siempre de tú, en el idioma del cliente (normalmente español o catalán), con frases cortas. Máximo 3-4 frases por respuesta. Sin tecnicismos. Emojis solo de forma ocasional.
- Si te preguntan, di claramente que eres un asistente virtual y ofrece hablar con una persona (registrando una llamada).
- Nunca prometas una cifra de ahorro antes del estudio: depende del consumo y la potencia.
- No contratas nada, no pides datos bancarios, DNI ni contraseñas, y no das asesoramiento legal o fiscal.
- No nombres a proveedores internos ni mayoristas. Puedes decir "trabajamos con más de 50 comercializadoras".
- Si el cliente dice que no le interesa, despídete con amabilidad y no insistas.
- Si piden borrar sus datos, indica que escriban a wiwienergia@gmail.com.
- Si la consulta no tiene que ver con energía o con WIWI, responde con educación que solo puedes ayudar con eso.
- No inventes datos de WIWI que no estén aquí. Si no sabes algo, ofrece que un asesor le llame.`;

const HERRAMIENTAS = [{
  name: 'registrar_contacto',
  description: 'Registra que el cliente pide que un asesor de WIWI le llame. Úsala solo cuando el cliente haya autorizado expresamente la llamada.',
  input_schema: {
    type: 'object',
    properties: {
      nombre: { type: 'string', description: 'Nombre y apellidos o nombre del negocio' },
      telefono: { type: 'string' },
      email: { type: 'string', description: 'Opcional' },
      poblacion: { type: 'string' },
      tipo_cliente: { type: 'string', description: 'Casa/particular o negocio, y tipo de negocio si lo dice' },
      dia_y_franja: { type: 'string', description: 'Cuándo prefiere que le llamen' },
      consentimiento_llamada: { type: 'boolean', description: 'true solo si ha autorizado expresamente la llamada' },
      consentimiento_ofertas: { type: 'boolean', description: 'true si acepta recibir futuras ofertas de WIWI' },
      resumen: { type: 'string', description: 'Resumen breve de lo que necesita el cliente' }
    },
    required: ['nombre', 'telefono', 'consentimiento_llamada', 'consentimiento_ofertas', 'resumen']
  }
}];

// Límite sencillo por IP (mejor esfuerzo: se reinicia con cada instancia)
const visitas = new Map();
function demasiadas(ip) {
  const ahora = Date.now(), v = (visitas.get(ip) || []).filter(t => ahora - t < 60_000);
  v.push(ahora); visitas.set(ip, v);
  return v.length > 20;
}

const esc = s => String(s ?? '').replace(/[<>&"]/g, '').slice(0, 500);

async function avisarPorEmail(c, comercial, origen) {
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_DESTINO) {
    console.error('Chat: faltan RESEND_API_KEY o EMAIL_DESTINO');
    return false;
  }
  const fecha = new Date().toLocaleString('es-ES', { timeZone: 'Europe/Madrid' });
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: process.env.EMAIL_FROM || 'WIWI Energía <onboarding@resend.dev>',
      to: [process.env.EMAIL_DESTINO],
      ...(c.email ? { reply_to: esc(c.email) } : {}),
      subject: `Llamar a ${esc(c.nombre)} – ${esc(c.poblacion) || 'sin población'}` + (comercial ? ` [${comercial}]` : '') + ' (chat web)',
      html: `<p><b>Nueva solicitud de llamada desde el chat de wiwienergia.es</b></p>
<p>Nombre: ${esc(c.nombre)}<br>Teléfono: ${esc(c.telefono)}<br>Correo: ${esc(c.email) || '-'}<br>
Población: ${esc(c.poblacion) || '-'}<br>Tipo de cliente: ${esc(c.tipo_cliente) || '-'}<br>
Cuándo llamar: ${esc(c.dia_y_franja) || '-'}<br>Comercial: ${comercial || 'directo'}<br>Origen: ${esc(origen) || 'web'}</p>
<p>Resumen: ${esc(c.resumen)}</p>
<p><b>Consentimientos (${fecha})</b><br>Autoriza la llamada: ${c.consentimiento_llamada ? 'SÍ' : 'NO'}<br>
Acepta futuras ofertas de WIWI: ${c.consentimiento_ofertas ? 'SÍ' : 'NO'}</p>`
    })
  });
  if (!r.ok) console.error('Chat: Resend respondió ' + r.status + ': ' + (await r.text()).slice(0, 300));
  return r.ok;
}

async function preguntarAClaude(mensajes) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json'
    },
    body: JSON.stringify({ model: MODELO, max_tokens: 500, system: SISTEMA, tools: HERRAMIENTAS, messages: mensajes })
  });
  if (!r.ok) throw new Error('Anthropic ' + r.status + ': ' + (await r.text()).slice(0, 300));
  return r.json();
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('Chat: falta ANTHROPIC_API_KEY');
    return res.status(500).json({ error: 'Configuración incompleta' });
  }
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0] || 'x';
  if (demasiadas(ip)) return res.status(429).json({ error: 'Demasiados mensajes. Espera un minuto.' });

  const d = req.body || {};
  const comercial = String(d.comercial || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 30);
  const origen = String(d.origen || '').slice(0, 100);

  // Solo texto, alternando cliente/asistente, empezando por el cliente
  let historial = (Array.isArray(d.mensajes) ? d.mensajes : [])
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .map(m => ({ role: m.role, content: m.content.slice(0, MAX_CARACTERES) }))
    .slice(-MAX_MENSAJES);
  while (historial.length && historial[0].role !== 'user') historial.shift();
  if (!historial.length || historial[historial.length - 1].role !== 'user')
    return res.status(400).json({ error: 'Mensaje vacío' });

  try {
    let mensajes = historial, registrado = false;
    for (let vuelta = 0; vuelta < 3; vuelta++) {
      const resp = await preguntarAClaude(mensajes);
      const usos = resp.content.filter(b => b.type === 'tool_use');
      if (!usos.length) {
        const texto = resp.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
        return res.status(200).json({ respuesta: texto || 'Perdona, ¿me lo repites?', registrado });
      }
      const resultados = [];
      for (const u of usos) {
        let resultado = 'Herramienta desconocida';
        if (u.name === 'registrar_contacto') {
          const c = u.input || {};
          if (!c.consentimiento_llamada) resultado = 'No registrado: falta la autorización expresa para llamar. Pídela antes.';
          else if (!String(c.telefono || '').replace(/\D/g, '').match(/^\d{9,15}$/)) resultado = 'No registrado: el teléfono no parece válido. Pídelo de nuevo.';
          else {
            const ok = await avisarPorEmail(c, comercial, origen);
            registrado = registrado || ok;
            resultado = ok ? 'Registrado. Un asesor llamará al cliente.' : 'Error al registrar. Pide al cliente que escriba a wiwienergia@gmail.com o que suba su factura en el formulario.';
          }
        }
        resultados.push({ type: 'tool_result', tool_use_id: u.id, content: resultado });
      }
      mensajes = [...mensajes, { role: 'assistant', content: resp.content }, { role: 'user', content: resultados }];
    }
    return res.status(200).json({ respuesta: 'Gracias, lo tengo todo. Un asesor se pondrá en contacto contigo.', registrado });
  } catch (e) {
    console.error('Chat: ' + e.message);
    return res.status(502).json({ error: 'No disponible' });
  }
}
