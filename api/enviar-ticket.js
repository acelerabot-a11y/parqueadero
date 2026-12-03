// Envia el ticket de ingreso por WhatsApp (plantilla aprobada de Meta).
// El navegador solo manda el id del registro: el celular, la placa y la hora
// se leen de Firestore en el servidor, asi nadie puede usar esta funcion para
// escribir a numeros que no se registraron en el parqueadero.
//
// Variables de entorno en Vercel:
//   WHATSAPP_TOKEN     token del usuario del sistema (obligatoria)
//   WHATSAPP_PHONE_ID  identificador del numero (por defecto el del parqueadero)
//   WHATSAPP_TEMPLATE  nombre de la plantilla (por defecto ticket_ingreso_parqueadero)
//   WHATSAPP_LANG      idioma de la plantilla (por defecto es_CO)

const PROJECT = 'parqueadero-95546';
const API_KEY = 'AIzaSyAye01eZwHsSSOAXNmbZaTO4qrOr_-XEKQ'; // clave publica web de Firebase (la misma de index.html)
const DOCS = 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents/registros/';
const MAX_EDAD_MIN = 30; // solo se envia para ingresos recientes

function valor(f) {
  if (!f) return undefined;
  if ('stringValue' in f) return f.stringValue;
  if ('integerValue' in f) return Number(f.integerValue);
  if ('doubleValue' in f) return f.doubleValue;
  if ('booleanValue' in f) return f.booleanValue;
  if ('timestampValue' in f) return f.timestampValue;
  if ('mapValue' in f) {
    const o = {};
    const campos = (f.mapValue && f.mapValue.fields) || {};
    for (const k in campos) o[k] = valor(campos[k]);
    return o;
  }
  return undefined;
}

async function leerRegistro(id) {
  // El registro puede tardar un instante en llegar a la nube: reintentar
  for (let i = 0; i < 4; i++) {
    const r = await fetch(DOCS + encodeURIComponent(id) + '?key=' + API_KEY);
    if (r.ok) {
      const d = await r.json();
      const o = {};
      for (const k in d.fields || {}) o[k] = valor(d.fields[k]);
      return o;
    }
    if (r.status !== 404) throw new Error('Firestore ' + r.status);
    await new Promise(function (res) { setTimeout(res, 700); });
  }
  return null;
}

async function marcarEnviado(id, info) {
  const url = DOCS + encodeURIComponent(id) + '?key=' + API_KEY + '&updateMask.fieldPaths=whatsapp';
  const campos = {};
  for (const k in info) campos[k] = { stringValue: String(info[k]) };
  await fetch(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: { whatsapp: { mapValue: { fields: campos } } } })
  }).catch(function () {});
}

function fechaBogota(iso) {
  const d = new Date(iso);
  const f = new Intl.DateTimeFormat('es-CO', {
    timeZone: 'America/Bogota', day: 'numeric', month: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true
  }).formatToParts(d);
  const p = {};
  f.forEach(function (x) { p[x.type] = x.value; });
  const ampm = /p/i.test(p.dayPeriod || '') ? 'PM' : 'AM';
  return p.day + '/' + p.month + '/' + p.year + ' ' + p.hour + ':' + p.minute + ' ' + ampm;
}

function numeroWA(cel) {
  let n = String(cel || '').replace(/[^0-9]/g, '');
  if (n.length === 10 && n[0] === '3') n = '57' + n;
  return n;
}

module.exports = async function (req, res) {
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Use POST' }); return; }
  const token = process.env.WHATSAPP_TOKEN;
  if (!token) { res.status(500).json({ ok: false, error: 'Falta WHATSAPP_TOKEN en Vercel' }); return; }

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const id = String((body && body.id) || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!id) { res.status(400).json({ ok: false, error: 'Falta el id del registro' }); return; }

  try {
    const r = await leerRegistro(id);
    if (!r) { res.status(404).json({ ok: false, error: 'Registro no encontrado' }); return; }
    if (r.whatsapp && r.whatsapp.estado === 'enviado') {
      res.status(200).json({ ok: true, yaEnviado: true, mensaje: r.whatsapp.mensaje }); return;
    }
    if (r.salida) { res.status(409).json({ ok: false, error: 'El vehículo ya salió' }); return; }
    const edadMin = (Date.now() - new Date(r.fecha).getTime()) / 60000;
    if (!(edadMin < MAX_EDAD_MIN)) { res.status(409).json({ ok: false, error: 'El registro no es reciente' }); return; }
    const to = numeroWA(r.celular);
    if (to.length < 11) { res.status(400).json({ ok: false, error: 'Celular inválido o vacío' }); return; }

    const phoneId = process.env.WHATSAPP_PHONE_ID || '1510732418785706';
    const resp = await fetch('https://graph.facebook.com/v25.0/' + phoneId + '/messages', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: to,
        type: 'template',
        template: {
          name: process.env.WHATSAPP_TEMPLATE || 'ticket_ingreso_parqueadero',
          language: { code: process.env.WHATSAPP_LANG || 'es_CO' },
          components: [
            { type: 'body', parameters: [
              { type: 'text', text: String(r.placa || '').toUpperCase() },
              { type: 'text', text: fechaBogota(r.fecha) }
            ] },
            { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: id }] }
          ]
        }
      })
    });
    const data = await resp.json().catch(function () { return {}; });
    if (!resp.ok) {
      const msg = (data.error && (data.error.error_data && data.error.error_data.details || data.error.message)) || ('HTTP ' + resp.status);
      await marcarEnviado(id, { estado: 'error', error: msg.slice(0, 300), fecha: new Date().toISOString() });
      res.status(502).json({ ok: false, error: msg }); return;
    }
    const mensaje = data.messages && data.messages[0] && data.messages[0].id || '';
    await marcarEnviado(id, { estado: 'enviado', mensaje: mensaje, para: to, fecha: new Date().toISOString() });
    res.status(200).json({ ok: true, mensaje: mensaje });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e && e.message || e) });
  }
};
