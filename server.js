const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
// Captura el cuerpo crudo para validar X-Hub-Signature-256 (debe ir antes de cualquier otro parser).
app.use(express.json({
  limit:"1mb",
  verify:(req,_res,buf)=>{ req.rawBody=Buffer.from(buf); }
}));

const PORT = process.env.PORT || 3000;
const VERIFY_TOKEN = process.env.META_VERIFY_TOKEN || "";
const ACCESS_TOKEN = process.env.META_ACCESS_TOKEN || "";
const PHONE_NUMBER_ID = process.env.META_PHONE_NUMBER_ID || "";
const META_APP_SECRET = process.env.META_APP_SECRET || "";
const AI_AGENT_URL = process.env.AI_AGENT_URL || "";
const AI_PUBLIC_KEY = process.env.AI_PUBLIC_KEY || "";
const WORKSPACE_ID = process.env.WORKSPACE_ID || "";

// Canales: el número principal (WIA) y, opcionalmente, números de demostración (p. ej. el número de pruebas de Meta)
// que atienden con OTRO espacio de trabajo. Meta indica en cada mensaje a qué número llegó (metadata.phone_number_id).
// DEMO_ROUTES = JSON: [{"key":"demo-spa","phone_number_id":"…","public_key":"…","workspace_id":"…","lang":"en"}]
const MAIN_ROUTE = {key:"",phone_number_id:PHONE_NUMBER_ID,public_key:AI_PUBLIC_KEY,workspace_id:WORKSPACE_ID,lang:"es"};
const DEMO_ROUTES = (()=>{
  try{
    const list=JSON.parse(process.env.DEMO_ROUTES||"[]");
    return (Array.isArray(list)?list:[])
      .filter(r=>r&&r.key&&r.phone_number_id&&r.public_key&&(r.from||String(r.phone_number_id)!==String(PHONE_NUMBER_ID)))
      .map(r=>({key:String(r.key),phone_number_id:String(r.phone_number_id),...(r.from?{from:String(r.from).replace(/\D/g,"")}:{}),public_key:String(r.public_key),workspace_id:r.workspace_id?String(r.workspace_id):"",lang:r.lang==="en"?"en":"es",
        ...(/^https:\/\/[a-z0-9]+\.supabase\.co\/functions\/v1\/[a-z0-9-]+$/i.test(String(r.agent_url||""))?{agent_url:String(r.agent_url)}:{}),
        ...(r.humanize===true?{humanize:true}:{})}));
  }catch(e){ console.error("DEMO_ROUTES inválido:",e?.message||e); return []; }
})();
// Una ruta con "from" atiende solo a ese remitente en ese número (p. ej. ARGOS para el director en el número principal).
function routeForNumber(phoneNumberId, from){
  const id=String(phoneNumberId||""), f=String(from||"").replace(/\D/g,"");
  return (f && DEMO_ROUTES.find(r=>r.from===f && r.phone_number_id===id))
    || DEMO_ROUTES.find(r=>!r.from && r.phone_number_id===id) || MAIN_ROUTE;
}
function routeByKey(key){
  return (key && DEMO_ROUTES.find(r=>r.key===key)) || MAIN_ROUTE;
}
// Id de sesión: el principal sigue siendo solo el teléfono (sin cambios); los demos llevan prefijo.
const sessionId=(route,phone)=>route.key?`${route.key}:${phone}`:String(phone);
const phoneOf=sid=>String(sid).split(":").pop();
const TXT={
  es:{
    voice:"Recibí tu nota de voz 🎧, pero no logré escucharla bien. ¿Me la puedes enviar de nuevo o escribirme tu mensaje, por favor?",
    media:"Gracias por tu mensaje 🙏. Por ahora puedo leer mensajes de texto y notas de voz. ¿Me cuentas por escrito o en un audio en qué te puedo ayudar?",
    sent:"Listo ✅ Tu propuesta y roadmap fueron enviados al correo que nos proporcionaste.",
    noreply:"Gracias por escribirnos 🙌. No recibí una respuesta válida del agente.",
    down:"Gracias por escribirnos 🙌. En este momento no puedo procesar tu mensaje automáticamente. Un asesor de nuestro equipo te responderá pronto."
  },
  en:{
    voice:"I got your voice note 🎧, but I couldn't hear it clearly. Could you send it again or type your message, please?",
    media:"Thanks for your message 🙏. For now I can read text messages and voice notes. Could you tell me in writing or in a voice note how I can help you?",
    sent:"Done ✅ Your plan and quote were sent to the email you gave us.",
    noreply:"Thanks for reaching out 🙌. I didn't get a valid answer this time — could you write again?",
    down:"Thanks for reaching out 🙌. I can't process your message automatically right now. Someone from our team will reply soon."
  }
};
// Idioma de los textos fijos: el de la conversación (lo informa el agente) o el del número.
const t=(route,k,lang)=>(TXT[lang||route.lang]||TXT.es)[k];
const langOf=(sid,route)=>{ try{ return store()[sid]?.lang||route.lang; }catch(_){ return route.lang; } };
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "conversations.json");

fs.mkdirSync(DATA_DIR, {recursive:true});
if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, "{}", "utf8");

const store = () => {
  try { return JSON.parse(fs.readFileSync(DATA_FILE,"utf8")); }
  catch { return {}; }
};
const save = x => fs.writeFileSync(DATA_FILE, JSON.stringify(x,null,2), "utf8");

function isFreshConversationRequest(message){
  // Un saludo o una solicitud del menú de servicios inicia una conversación comercial nueva.
  return /^\s*(hola|holi|buen[oa]s?(?: d[ií]as| tardes| noches)?|saludos)\b/i.test(message)
    || /\b(cu[aá]les son|qu[eé]|ver|conocer|informaci[oó]n (?:de|sobre)|sus|los|tus)\s+servicios\b/i.test(message);
}
function resetSession(phone){
  const all=store();
  const route=all[phone]?.route;
  all[phone]={phone:phoneOf(phone),...(route?{route}:{}),lead:{},state:{},conversation_id:null,messages:[]};
  save(all);
  return all[phone];
}
function getSession(phone){
  const all=store();
  all[phone] ||= {
    phone:phoneOf(phone),
    lead:{},
    state:{},
    conversation_id:null,
    messages:[]
  };
  save(all);
  return all[phone];
}

function updateSession(phone, patch){
  const all=store();
  all[phone] ||= {phone:phoneOf(phone),lead:{},state:{},conversation_id:null,messages:[]};
  all[phone]={...all[phone],...patch};
  save(all);
  return all[phone];
}

function addMessage(phone, role, content){
  const all=store();
  all[phone] ||= {phone:phoneOf(phone),lead:{},state:{},conversation_id:null,messages:[]};
  all[phone].messages.push({role,content,at:new Date().toISOString()});
  all[phone].messages=all[phone].messages.slice(-40);
  save(all);
}

function verifyMetaSignature(req){
  if(!META_APP_SECRET) return true;
  const signature=req.get("x-hub-signature-256");
  if(!signature||!req.rawBody) return false;
  const expected="sha256="+crypto
    .createHmac("sha256",META_APP_SECRET)
    .update(req.rawBody)
    .digest("hex");
  const a=Buffer.from(signature), b=Buffer.from(expected);
  return a.length===b.length && crypto.timingSafeEqual(a,b);
}

app.get("/p/:token",async(req,res)=>{
  try{
    if(!AI_AGENT_URL) return res.sendStatus(503);
    const response=await fetch(AI_AGENT_URL,{
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({action:"view",token:req.params.token})
    });
    const raw=await response.text();
    if(!response.ok) return res.status(404).send("Propuesta no disponible");
    const data=JSON.parse(raw);
    // Roadmap interactivo con los datos de esta propuesta; si falta la plantilla, se muestra la propuesta estática.
    // Plantilla propia del espacio (p. ej. "luna-studio" → roadmap-luna-studio.html); si no existe, la de WIA.
    const own=data?.data?.template && /^[a-z0-9-]+$/.test(data.data.template) ? path.join(__dirname,`roadmap-${data.data.template}.html`) : null;
    const tplPath=own && fs.existsSync(own) ? own : path.join(__dirname,"roadmap.html");
    if(data?.data && fs.existsSync(tplPath)){
      const tpl=fs.readFileSync(tplPath,"utf8");
      const json=JSON.stringify(data.data).replace(/</g,"\\u003c");
      const html=tpl.replace(/\/\*DATA\*\/[\s\S]*?\/\*\/DATA\*\//,()=>"/*DATA*/"+json+"/*/DATA*/");
      return res.set("Cache-Control","no-store").type("html").send(html);
    }
    if(!data?.html) return res.sendStatus(404);
    res.set("Cache-Control","no-store").type("html").send(data.html);
  }catch(error){
    console.error(new Date().toISOString(),"Error vista propuesta:",error?.message||error);
    res.sendStatus(500);
  }
});


// Roadmap de una cita (negocios de citas con plantilla propia, p. ej. Luna Spa): /r/{id de la cita}.
app.get("/r/:id",async(req,res)=>{
  try{
    if(!AI_AGENT_URL || !/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.sendStatus(404);
    const response=await fetch(AI_AGENT_URL,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"appt_view",id:req.params.id})});
    if(!response.ok) return res.status(404).send("Plan no disponible");
    const data=await response.json();
    const t=data?.data?.template;
    const tplPath=t && /^[a-z0-9-]+$/.test(t) ? path.join(__dirname,`roadmap-${t}.html`) : null;
    if(!tplPath || !fs.existsSync(tplPath)) return res.sendStatus(404);
    const json=JSON.stringify(data.data).replace(/</g,"\\u003c");
    const html=fs.readFileSync(tplPath,"utf8").replace(/\/\*DATA\*\/[\s\S]*?\/\*\/DATA\*\//,()=>"/*DATA*/"+json+"/*/DATA*/");
    return res.set("Cache-Control","no-store").type("html").send(html);
  }catch(error){
    console.error(new Date().toISOString(),"Error plan de cita:",error?.message||error);
    res.sendStatus(500);
  }
});

// Logo de marca usado en correos y roadmap.
app.use("/media",express.static(path.join(__dirname,"media"),{maxAge:"7d"}));
app.get(["/spas","/spas/es"],(_req,res)=>res.set("Cache-Control","public, max-age=600").sendFile(path.join(__dirname,"spas.html")));
app.get("/brand/logo.png",(_req,res)=>res.set("Cache-Control","public, max-age=604800").sendFile(path.join(__dirname,"logo.png")));

// AI BUSINESS ARCHITECT — workspace interno de chats
app.get("/architect",(_req,res)=>{
  try { res.type("html").send(fs.readFileSync(path.join(__dirname,"architect.html"),"utf8")); }
  catch(e){ console.error("architect.html",e); res.sendStatus(500); }
});
app.post("/architect-api",async(req,res)=>{
  try{
    if(!AI_AGENT_URL || !AI_PUBLIC_KEY) return res.status(503).json({ok:false,error:"AI Business Architect no configurado"});
    const b=req.body||{};
    const payload={action:"architect",public_key:AI_PUBLIC_KEY,workspace_id:WORKSPACE_ID||undefined,...b};
    const response=await fetch(AI_AGENT_URL,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(60000)});
    const raw=await response.text();
    res.status(response.status).type("json").send(raw);
  }catch(e){ console.error(new Date().toISOString(),"Architect API:",e?.message||e); res.status(500).json({ok:false,error:"Error del agente"}); }
});

app.get("/health",(_req,res)=>res.json({
  ok:true,
  product:"SIERRA — Asistente Comercial Inteligente",
  whatsapp:!!(ACCESS_TOKEN&&PHONE_NUMBER_ID),
  ai:!!AI_AGENT_URL,
  workspace:!!WORKSPACE_ID
}));

// Política de privacidad pública (requerida por Meta para publicar la app).
app.get(["/privacidad","/privacy"],(_req,res)=>{
  res.type("html").send(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Política de privacidad — AI Cliente Inteligente</title>
<style>body{font-family:system-ui,Arial,sans-serif;max-width:760px;margin:0 auto;padding:24px 16px;line-height:1.6;color:#1d1d1f}h1{font-size:1.6rem}h2{font-size:1.15rem;margin-top:1.6em}</style></head><body>
<h1>Política de privacidad — AI Cliente Inteligente</h1>
<p><b>Responsable:</b> William Hernández Uribe — AI Business Architect. Medellín, Colombia. Contacto: <a href="mailto:arqwilliamhernandez@gmail.com">arqwilliamhernandez@gmail.com</a>.</p>
<h2>1. Qué datos tratamos</h2>
<p>Cuando nos escribes por WhatsApp tratamos tu número de teléfono, el contenido de tus mensajes y los datos que decidas compartir (por ejemplo nombre, empresa o correo electrónico).</p>
<h2>2. Para qué los usamos</h2>
<p>Para responder tus consultas, entender tu necesidad, preparar recomendaciones, roadmaps y cotizaciones, y dar seguimiento comercial. Cuando se cumplen las reglas comerciales autorizadas y confirmas que deseas avanzar, el sistema puede preparar y enviar automáticamente la propuesta y el roadmap por correo.</p>
<h2>3. Con quién los compartimos</h2>
<p>Solo con los proveedores tecnológicos necesarios para prestar el servicio: Meta (WhatsApp Business Platform), nuestro proveedor de alojamiento, nuestra base de datos y el proveedor del modelo de inteligencia artificial que procesa los mensajes. No vendemos tus datos.</p>
<h2>4. Conservación</h2>
<p>Conservamos la información mientras exista una relación comercial o hasta que solicites su eliminación.</p>
<h2>5. Tus derechos</h2>
<p>Puedes conocer, actualizar, rectificar o solicitar la eliminación de tus datos, y revocar tu autorización, conforme a la Ley 1581 de 2012 de Colombia, escribiendo a <a href="mailto:arqwilliamhernandez@gmail.com">arqwilliamhernandez@gmail.com</a>. Atenderemos tu solicitud en los plazos legales.</p>
<h2>6. Eliminación de datos</h2>
<p>Para eliminar tus datos envía un correo a la dirección anterior con el asunto "Eliminar mis datos" indicando tu número de WhatsApp.</p>
<p style="color:#666;font-size:.9rem">Última actualización: 25 de septiembre de 2026.</p>
</body></html>`);
});

app.get("/webhook",(req,res)=>{
  const mode=req.query["hub.mode"];
  const token=req.query["hub.verify_token"];
  const challenge=req.query["hub.challenge"];
  if(mode==="subscribe" && token===VERIFY_TOKEN) return res.status(200).send(challenge);
  return res.sendStatus(403);
});

async function callAgent(action, phone, extra={}, route=MAIN_ROUTE){
  const s=getSession(phone);
  // Una ruta de demostración puede usar otro motor (p. ej. ci-agent-staging): DEMO_ROUTES [{..., "agent_url":"…"}].
  const agentUrl=route.agent_url||AI_AGENT_URL;
  if(!agentUrl) throw new Error("AI_AGENT_URL no configurada");

  const response=await fetch(agentUrl,{
    method:"POST",
    signal:AbortSignal.timeout(55000),
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({
      action,
      public_key:route.public_key,
      workspace_id:route.workspace_id || undefined,
      conversation_id:s.conversation_id || null,
      lead:{phone:phoneOf(phone),...s.lead},
      state:s.state,
      history:s.messages.slice(-16),
      ...extra
    })
  });

  const raw=await response.text();
  let data={};
  try{ data=raw?JSON.parse(raw):{}; }catch{}

  if(!response.ok){
    console.error(new Date().toISOString(),`AI ${action} ${response.status}:`,raw.slice(0,1000));
    if(response.status===404 && raw.includes("CONVERSATION_NOT_FOUND")){
      updateSession(phone,{conversation_id:null});
    }
    throw new Error(`AI ${action} ${response.status}`);
  }

  updateSession(phone,{
    conversation_id:data.conversation_id || s.conversation_id,
    lead:{...s.lead,...(data.lead||{})},
    state:{...s.state,...(data.state||{}),...(data.auto_send_token?{auto_send_token:data.auto_send_token}: {})}
  });

  return data;
}

// Transcribe una nota de voz de WhatsApp vía ci-agent (action "transcribe"). Devuelve "" si no se pudo.
async function transcribeVoice(mediaId, route=MAIN_ROUTE){
  if(!mediaId || !AI_AGENT_URL || !route.public_key) return "";
  try{
    const r=await fetch(route.agent_url||AI_AGENT_URL,{method:"POST",signal:AbortSignal.timeout(50000),headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"transcribe",public_key:route.public_key,media_id:mediaId})});
    const d=await r.json().catch(()=>({}));
    if(!r.ok){ console.error(new Date().toISOString(),"Transcripción",r.status,JSON.stringify(d).slice(0,300)); return ""; }
    return String(d.text||"").trim();
  }catch(e){
    console.error(new Date().toISOString(),"Transcripción:",e?.message||e);
    return "";
  }
}

async function forwardImage(message, phone, route, send){
  if(!AI_AGENT_URL || !route.public_key || !message.image?.id) return false;
  try{
    const r=await fetch(route.agent_url||AI_AGENT_URL,{method:"POST",signal:AbortSignal.timeout(55000),headers:{"Content-Type":"application/json"},
      body:JSON.stringify({action:"media",public_key:route.public_key,lead:{phone:phoneOf(phone)},media_id:message.image.id,mime:message.image.mime_type||"image/jpeg",caption:message.image.caption||""})});
    if(!r.ok) return false;
    const d=await r.json().catch(()=>null);
    if(!d || d.ok===false) return false;
    if(d.reply) await send(d.reply);
    console.log(new Date().toISOString(),"Foto reenviada al agente desde ...",String(phone).slice(-4));
    return true;
  }catch(e){
    console.error(new Date().toISOString(),"Reenvío de foto:",e?.message||e);
    return false;
  }
}

async function askAI(message, phone, newConversation=false, route=MAIN_ROUTE){
  try{
    const data=await callAgent("chat",phone,{message,...(newConversation?{new_conversation:true}: {})},route);
    if(data?.lang==="en"||data?.lang==="es") updateSession(phone,{lang:data.lang});

    // Persistir explícitamente la propuesta/autorización devuelta por ci-agent.
    // Esto evita perder el vínculo entre la conversación actual y el envío automático.
    if(data?.proposal?.id){
      const current=getSession(phone);
      updateSession(phone,{
        state:{
          ...current.state,
          proposal_id:data.proposal.id,
          proposal_ready:true,
          ...(data.proposal.auto_send_token
            ? {auto_send_token:data.proposal.auto_send_token}
            : {})
        }
      });
    }

    return data.reply || t(route,"noreply",langOf(phone,route));
  }catch(error){
    console.error(new Date().toISOString(),"Error chat:",error?.message||error);
    return t(route,"down",langOf(phone,route));
  }
}

function hasEmail(lead){
  return typeof lead?.email==="string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lead.email.trim());
}

function getProposalId(state, lead){
  // A proposal is only eligible for automatic sending when the CURRENT
  // conversation has explicitly reached the proposal stage. Historical
  // proposal ids are deliberately ignored during normal chat recovery.
  if(state?.proposal_ready === true || state?.current_proposal_ready === true){
    return state?.proposal_id ||
      state?.quote_id ||
      state?.proposal?.id ||
      lead?.proposal_id ||
      lead?.quote_id ||
      null;
  }
  return null;
}

async function maybeApproveAndSend(phone, route=MAIN_ROUTE){
  const session=getSession(phone);
  const proposalId=getProposalId(session.state,session.lead);
  const autoSendToken=session.state?.auto_send_token;

  if(!proposalId || !hasEmail(session.lead) || !autoSendToken) return null;
  if(session.state?.email_result?.ok===true) return null; // ya enviado: no repetir envío ni confirmación

  try{
    const sent=await callAgent("auto_send",phone,{
      proposal_id:proposalId,
      auto_send_token:autoSendToken,
      public_key:route.public_key
    },route);

    const sentOk=sent?.sent===true || sent?.ok===true || sent?.already_sent===true;

    updateSession(phone,{state:{
      ...getSession(phone).state,
      email_result:{ok:sentOk,at:new Date().toISOString(),response:sent}
    }});

    if(!sentOk){
      console.error(new Date().toISOString(),"auto_send no confirmó éxito:",JSON.stringify(sent).slice(0,1000));
      return null;
    }

    return {sent:true};
  }catch(error){
    console.error(new Date().toISOString(),"Error auto_send:",error?.message||error);
    return null;
  }
}

async function sendWhatsAppText(to,body,route=MAIN_ROUTE){
  const phoneNumberId=route.phone_number_id||PHONE_NUMBER_ID;
  if(!ACCESS_TOKEN||!phoneNumberId) throw new Error("WhatsApp credentials are not configured");
  const url=`https://graph.facebook.com/v23.0/${phoneNumberId}/messages`;
  const response=await fetch(url,{
    method:"POST",
    headers:{
      "Authorization":`Bearer ${ACCESS_TOKEN}`,
      "Content-Type":"application/json"
    },
    body:JSON.stringify({
      messaging_product:"whatsapp",
      to,
      type:"text",
      text:{preview_url:false,body:String(body).slice(0,4096)}
    })
  });
  if(!response.ok) throw new Error(`WhatsApp ${response.status}: ${await response.text()}`);
}

// ===== Conversación humana (HUMANIZE=on) =====
// Apagado por defecto: sin la variable HUMANIZE, el servidor se comporta exactamente como antes.
// Encendido: 1) marca el mensaje como leído y muestra "escribiendo…" apenas llega;
// 2) el primer mensaje de la conversación sale al instante; los siguientes respetan una pausa
//    natural corta (1,5–4 s según el largo, descontando lo que ya tardó la IA);
// 3) las respuestas largas se envían en 2–3 burbujas cortas (los menús numerados nunca se parten).
const HUMANIZE_ALL=/^(1|on|true|si|sí)$/i.test(process.env.HUMANIZE||"");
// También se puede encender solo para una ruta de demostración: DEMO_ROUTES [{..., "humanize":true}].
const humanizeOn=route=>HUMANIZE_ALL||route?.humanize===true;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

async function showTyping(messageId,route=MAIN_ROUTE){
  if(!humanizeOn(route)||!messageId) return;
  const phoneNumberId=route.phone_number_id||PHONE_NUMBER_ID;
  if(!ACCESS_TOKEN||!phoneNumberId) return;
  try{
    const r=await fetch(`https://graph.facebook.com/v23.0/${phoneNumberId}/messages`,{
      method:"POST",
      signal:AbortSignal.timeout(5000),
      headers:{"Authorization":`Bearer ${ACCESS_TOKEN}`,"Content-Type":"application/json"},
      body:JSON.stringify({messaging_product:"whatsapp",status:"read",message_id:messageId,typing_indicator:{type:"text"}})
    });
    if(!r.ok) console.error(new Date().toISOString(),"Escribiendo…",r.status,(await r.text()).slice(0,200));
  }catch(e){ console.error(new Date().toISOString(),"Escribiendo…:",e?.message||e); }
}

// Divide una respuesta en burbujas por párrafos (línea en blanco). Un bloque con lista numerada
// o con viñetas se mantiene entero. Máximo 3 burbujas; los textos cortos no se dividen.
function splitBubbles(text){
  const body=String(text||"").trim();
  if(body.length<220) return [body];
  const parts=body.split(/\n\s*\n/).map(x=>x.trim()).filter(Boolean);
  if(parts.length<2) return [body];
  const isList=x=>/^\s*(\d+[.)]|[-•*])\s+/m.test(x);
  const merged=[];
  for(const part of parts){
    const prev=merged[merged.length-1];
    // Une con el anterior si el anterior es muy corto o si este bloque es la lista que el anterior introduce.
    if(prev!==undefined&&(prev.length<60||(isList(part)&&/:\s*$/.test(prev)))) merged[merged.length-1]=prev+"\n\n"+part;
    else merged.push(part);
  }
  while(merged.length>3){ const last=merged.pop(); merged[merged.length-1]+="\n\n"+last; }
  return merged;
}

// Pausa natural según el largo del texto (1,5–4 s), descontando lo que ya pasó desde que llegó el mensaje.
function naturalPause(text,elapsedMs){
  const target=Math.min(4000,Math.max(1500,String(text||"").length*25));
  return Math.max(0,target-elapsedMs);
}

async function sendHuman(to,reply,route,{startedAt,instant,messageId}){
  if(!humanizeOn(route)) return sendWhatsAppText(to,reply,route);
  const bubbles=splitBubbles(reply);
  for(let i=0;i<bubbles.length;i++){
    if(i===0){
      if(!instant) await sleep(naturalPause(bubbles[0],Date.now()-startedAt));
    }else{
      await showTyping(messageId,route);
      await sleep(Math.min(2500,Math.max(1000,bubbles[i].length*15)));
    }
    await sendWhatsAppText(to,bubbles[i],route);
  }
}

// Meta puede reenviar el mismo evento; se procesa cada message.id una sola vez.
const seen=new Set();
function firstTime(id){
  if(!id) return true;
  if(seen.has(id)) return false;
  seen.add(id);
  if(seen.size>2000) seen.delete(seen.values().next().value);
  return true;
}

app.post("/webhook",async(req,res)=>{
  if(!verifyMetaSignature(req)){
    console.error(new Date().toISOString(),"Webhook rechazado: firma X-Hub-Signature-256 inválida (revisar META_APP_SECRET)", req.get("x-hub-signature-256")?"con firma":"sin firma");
    return res.sendStatus(401);
  }
  const n=(req.body.entry||[]).reduce((k,e)=>k+(e.changes||[]).reduce((m,c)=>m+(c.value?.messages||[]).length,0),0);
  console.log(new Date().toISOString(),`Webhook recibido: ${n} mensaje(s)`);
  // Estados de entrega: se registra cuando Meta NO entrega un mensaje (p. ej. aviso al asesor), con el motivo.
  try{
    for(const e of (req.body.entry||[])) for(const c of (e.changes||[])) for(const st of (c.value?.statuses||[])){
      if(st.status==="failed"){
        const er=(st.errors||[])[0]||{};
        const to=String(st.recipient_id||"");
        console.error(new Date().toISOString(),`Entrega FALLIDA a ...${to.slice(-4)}: código ${er.code||"?"} — ${er.title||""} ${er.error_data?.details||er.message||""}`.trim());
      }
    }
  }catch{}
  // Acknowledge Meta immediately.
  res.sendStatus(200);

  try{
    for(const entry of (req.body.entry||[])){
      for(const change of (entry.changes||[])){
        const pid=change.value?.metadata?.phone_number_id;
        for(const message of (change.value?.messages||[])){
          if(!firstTime(message.id)) continue;
          const from=message.from;
          if(!from) continue;
          const route=routeForNumber(pid,from);
          const phone=sessionId(route,from); // id de sesión (igual al teléfono en el número principal)
          const send=body=>sendWhatsAppText(from,body,route);
          const startedAt=Date.now();
          showTyping(message.id,route); // sin await: no retrasa el procesamiento
          if(route.key){ const all=store(); if(!all[phone]?.route){ getSession(phone); updateSession(phone,{route:route.key}); } }
          let text="";
          if(message.type==="text"){
            text=message.text?.body?.trim()||"";
          }else if(message.type==="audio"){
            // Nota de voz: se transcribe en ci-agent (Gemini) y se procesa como texto.
            text=await transcribeVoice(message.audio?.id,route);
            if(!text){
              try{ await send(t(route,"voice",langOf(phone,route))); }catch(e){ console.error(new Date().toISOString(),"Aviso audio:",e?.message||e); }
              continue;
            }
            console.log(new Date().toISOString(),"Nota de voz transcrita de ...",String(phone).slice(-4));
          }else if(["image","video","document","location","contacts"].includes(message.type)){
            if(message.type==="image" && await forwardImage(message,phone,route,send)) continue;
            try{ await send(t(route,"media",langOf(phone,route))); }catch(e){ console.error(new Date().toISOString(),"Aviso multimedia:",e?.message||e); }
            continue;
          }
          if(!text) continue; // reacciones, stickers y otros eventos se ignoran

          // Una nueva solicitud de servicios inicia una sesión comercial limpia.
          // No reutilizar nombre, email, propuesta, sector ni estado de una conversación anterior.
          const fresh=isFreshConversationRequest(text) || (route.lang==="en" && /^\s*(hi|hello|hey|good (morning|afternoon|evening))\b/i.test(text));
          if(fresh) resetSession(phone);

          try{
            const firstReply=fresh||!(getSession(phone).messages||[]).some(m=>m.role==="assistant");
            addMessage(phone,"user",text);
            const reply=await askAI(text,phone,fresh,route);
            addMessage(phone,"assistant",reply);
            // El saludo / primera respuesta sale al instante; las demás con pausa natural y en burbujas.
            await sendHuman(from,reply,route,{startedAt,instant:firstReply,messageId:message.id});

            const emailResult=await maybeApproveAndSend(phone,route);
            if(emailResult?.sent===true){
              await send(t(route,"sent",langOf(phone,route)));
              console.log(new Date().toISOString(),"Propuesta enviada por email a ...",String(phone).slice(-4));
            } else {
              // Watchdog: si el primer intento falla, reintenta a los 15s, 45s, 90s y 150s (siempre dentro de 3 minutos).
              [15000,45000,90000,150000].forEach((delay)=>setTimeout(async()=>{
                try{
                  const result=await maybeApproveAndSend(phone,route);
                  if(result?.sent===true){
                    await send(t(route,"sent",langOf(phone,route)));
                    console.log(new Date().toISOString(),"Propuesta enviada por email mediante reintento a ...",String(phone).slice(-4));
                  }
                }catch(error){
                  console.error(new Date().toISOString(),"Error watchdog email:",error?.message||error);
                }
              },delay));
            }

            console.log(new Date().toISOString(),`Respuesta enviada${route.key?` [${route.key}]`:""} a ...`,String(from).slice(-4));
          }catch(error){
            console.error(new Date().toISOString(),"Error procesando mensaje:",error?.message||error);
          }
        }
      }
    }
  }catch(error){
    console.error(new Date().toISOString(),error);
  }
});

// Contiene teléfonos y mensajes: solo disponible si ADMIN_TOKEN está configurado y se envía como Bearer.
app.get("/api/conversations",(req,res)=>{
  const adminToken=process.env.ADMIN_TOKEN||"";
  if(!adminToken || req.get("authorization")!==`Bearer ${adminToken}`) return res.sendStatus(404);
  res.json(Object.values(store()).map(x=>({
    phone:x.phone,
    lead:x.lead,
    state:x.state,
    conversation_id:x.conversation_id,
    messages:x.messages.slice(-20)
  })));
});

async function recoverPendingEmails(){
  try{
    const all=store();
    for(const [phone,session] of Object.entries(all)){
      if(!session?.state?.proposal_id || !session?.state?.auto_send_token || !hasEmail(session?.lead)) continue;
      if(session?.state?.email_result?.ok===true) continue;
      const route=routeByKey(session.route);
      const result=await maybeApproveAndSend(phone,route);
      if(result?.sent===true){
        try{
          await sendWhatsAppText(phoneOf(phone),t(route,"sent",langOf(phone,route)),route);
        }catch(error){
          console.error(new Date().toISOString(),"Email enviado pero no se pudo confirmar por WhatsApp:",error?.message||error);
        }
      }
    }
  }catch(error){
    console.error(new Date().toISOString(),"Error recuperando envíos pendientes:",error?.message||error);
  }
}

app.listen(PORT,async()=>{
  console.log(`AI Cliente Inteligente listening on :${PORT}`);
  if(DEMO_ROUTES.length) console.log("Números de demostración activos:",DEMO_ROUTES.map(r=>r.key).join(", "));
  await recoverPendingEmails();
});
