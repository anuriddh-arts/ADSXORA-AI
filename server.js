
/*
  ADSXORA AI
  Complete single-file AI application

  Install:
  npm init -y
  npm install express express-session better-sqlite3 bcryptjs multer openai dotenv

  .env file:
  OPENAI_API_KEY=your_api_key
  SESSION_SECRET=your_long_random_secret
  OPENAI_MODEL=gpt-4o-mini
  PORT=3000

  Run:
  node server.js
*/

const express = require("express");
const session = require("express-session");
const Database = require("better-sqlite3");
const bcrypt = require("bcryptjs");
const multer = require("multer");
const OpenAI = require("openai");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3000;

if (!process.env.OPENAI_API_KEY || !process.env.SESSION_SECRET) {
  throw new Error("Configure OPENAI_API_KEY and SESSION_SECRET.");
}

const ai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";

const db = new Database("adsxora.db");
db.pragma("journal_mode = WAL");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password TEXT NOT NULL,
  plan TEXT DEFAULT 'Free'
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  expires INTEGER NOT NULL
);
`);

app.use(express.json({ limit: "2mb" }));

class SQLiteSessionStore extends session.Store {
  get(sid, callback) {
    try {
      const row = db.prepare(
        "SELECT data FROM sessions WHERE sid=? AND expires>?"
      ).get(sid, Date.now());
      callback(null, row ? JSON.parse(row.data) : null);
    } catch (e) {
      callback(e);
    }
  }

  set(sid, data, callback) {
    try {
      const expires = data.cookie?.expires
        ? new Date(data.cookie.expires).getTime()
        : Date.now() + 7 * 86400000;

      db.prepare(`
        INSERT OR REPLACE INTO sessions (sid,data,expires)
        VALUES (?,?,?)
      `).run(sid, JSON.stringify(data), expires);

      callback?.(null);
    } catch (e) {
      callback?.(e);
    }
  }

  destroy(sid, callback) {
    db.prepare("DELETE FROM sessions WHERE sid=?").run(sid);
    callback?.(null);
  }
}

if (process.env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

app.use(session({
  name: "adsxora.sid",
  secret: process.env.SESSION_SECRET,
  store: new SQLiteSessionStore(),
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 7 * 86400000
  }
}));

function currentUser(req) {
  if (!req.session.userId) return null;
  return db.prepare(
    "SELECT id,name,email,plan FROM users WHERE id=?"
  ).get(req.session.userId);
}

function auth(req, res, next) {
  req.user = currentUser(req);
  if (!req.user) {
    return res.status(401).json({ error: "Please log in." });
  }
  next();
}

function loginSession(req, res, id) {
  req.session.regenerate(err => {
    if (err) return res.status(500).json({ error: "Session error." });
    req.session.userId = id;
    req.session.save(err => {
      if (err) return res.status(500).json({ error: "Session error." });
      res.json({ success: true });
    });
  });
}

// REGISTER
app.post("/register", async (req, res) => {
  const { name, email, password } = req.body || {};

  if (
    typeof name !== "string" ||
    typeof email !== "string" ||
    typeof password !== "string" ||
    !name.trim() ||
    !email.includes("@") ||
    password.length < 8 ||
    Buffer.byteLength(password) > 72
  ) {
    return res.status(400).json({
      error: "Enter a valid name, email and password of at least 8 characters."
    });
  }

  try {
    const hash = await bcrypt.hash(password, 12);
    const result = db.prepare(`
      INSERT INTO users(name,email,password)
      VALUES(?,?,?)
    `).run(name.trim().slice(0, 80), email.trim().toLowerCase(), hash);

    loginSession(req, res, result.lastInsertRowid);
  } catch {
    res.status(409).json({ error: "Email already registered." });
  }
});

// LOGIN
app.post("/login", async (req, res) => {
  const { email, password } = req.body || {};

  if (typeof email !== "string" || typeof password !== "string") {
    return res.status(400).json({ error: "Enter your login details." });
  }

  const user = db.prepare(
    "SELECT * FROM users WHERE email=?"
  ).get(email.trim().toLowerCase());

  if (!user || !(await bcrypt.compare(password, user.password))) {
    return res.status(401).json({ error: "Incorrect email or password." });
  }

  loginSession(req, res, user.id);
});

// LOGOUT
app.post("/logout", (req, res) => {
  req.session.destroy(() => {
    res.clearCookie("adsxora.sid");
    res.json({ success: true });
  });
});

// ACCOUNT
app.get("/me", (req, res) => {
  res.json({ user: currentUser(req) });
});

// CHAT HISTORY
app.get("/history", auth, (req, res) => {
  const messages = db.prepare(`
    SELECT role,content FROM messages
    WHERE user_id=? ORDER BY id ASC
  `).all(req.user.id);

  res.json({ messages });
});

// CLEAR HISTORY
app.post("/clear", auth, (req, res) => {
  db.prepare("DELETE FROM messages WHERE user_id=?")
    .run(req.user.id);
  res.json({ success: true });
});

// FILE UPLOAD
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    const types = [
      "image/jpeg",
      "image/png",
      "image/webp",
      "application/pdf",
      "text/plain"
    ];
    cb(types.includes(file.mimetype) ? null : new Error("Unsupported file."), types.includes(file.mimetype));
  }
});

// AI CHAT — NO DAILY MESSAGE QUOTA
app.post("/chat", auth, upload.single("file"), async (req, res) => {
  const message = String(req.body.message || "").trim();

  if (!message && !req.file) {
    return res.status(400).json({ error: "Write a message or attach a file." });
  }

  if (message.length > 50000) {
    return res.status(400).json({ error: "Message is too long." });
  }

  try {
    const history = db.prepare(`
      SELECT role,content FROM messages
      WHERE user_id=? ORDER BY id DESC LIMIT 30
    `).all(req.user.id).reverse();

    const content = [{
      type: "input_text",
      text: message || "Please explain this attachment."
    }];

    let savedMessage = message;

    if (req.file) {
      const file = req.file;
      const dataUrl = "data:" + file.mimetype + ";base64," +
        file.buffer.toString("base64");

      savedMessage += "\n[Attachment: " + file.originalname + "]";

      if (file.mimetype.startsWith("image/")) {
        content.push({
          type: "input_image",
          image_url: dataUrl
        });
      } else if (file.mimetype === "application/pdf") {
        content.push({
          type: "input_file",
          filename: file.originalname,
          file_data: dataUrl
        });
      } else {
        content.push({
          type: "input_text",
          text: file.buffer.toString("utf8").slice(0, 100000)
        });
      }
    }

    const response = await ai.responses.create({
      model: MODEL,
      instructions:
        "You are ADSXORA AI, a helpful multilingual AI assistant. " +
        "Support English, Hindi, Hinglish and other languages. " +
        "Help with education, coding, writing and everyday questions. " +
        "Explain step by step when useful. Be accurate and age appropriate.",
      input: [
        ...history.map(m => ({
          role: m.role,
          content: m.content
        })),
        { role: "user", content }
      ],
      max_output_tokens: 4000
    });

    const answer = response.output_text || "No answer generated.";

    db.transaction(() => {
      const insert = db.prepare(`
        INSERT INTO messages(user_id,role,content)
        VALUES(?,?,?)
      `);
      insert.run(req.user.id, "user", savedMessage);
      insert.run(req.user.id, "assistant", answer);
    })();

    res.json({ answer });
  } catch (error) {
    console.error(error.message);
    res.status(502).json({
      error: "AI request failed. Check API access, billing or rate limits."
    });
  }
});

// WEBSITE
app.get("/", (req, res) => {
res.type("html").send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ADSXORA AI</title>
<style>
*{box-sizing:border-box}
:root{
--bg:#101114;
--panel:#1b1d23;
--text:#f3f4f6;
--muted:#a4a8b5;
--border:#343640;
--accent:#7958ef
}
body.light{
--bg:#faf9ff;
--panel:#fff;
--text:#20202a;
--muted:#666674;
--border:#dedde7
}
body{
margin:0;
height:100dvh;
background:var(--bg);
color:var(--text);
font-family:Arial,system-ui,sans-serif
}
button,input,textarea{font:inherit}
button{
cursor:pointer;
padding:10px 14px;
border:1px solid var(--border);
border-radius:12px;
background:var(--panel);
color:var(--text)
}
button:disabled{opacity:.5}
.primary{background:var(--accent);color:white;border:0}
header{
display:flex;
justify-content:space-between;
align-items:center;
padding:15px 20px;
border-bottom:1px solid var(--border)
}
.brand{font-size:24px;font-weight:800;letter-spacing:1px}
.brand span{color:#9b83ff}
#app{height:100%;display:flex;flex-direction:column}
#auth{
width:min(400px,92%);
margin:auto;
background:var(--panel);
border:1px solid var(--border);
padding:25px;
border-radius:20px
}
input,textarea{
width:100%;
padding:12px;
background:var(--bg);
color:var(--text);
border:1px solid var(--border);
border-radius:12px
}
#auth input{margin-bottom:12px}
#auth button{width:100%;margin-top:8px}
#chatApp{flex:1;min-height:0;display:flex;flex-direction:column}
#toolbar{
display:flex;
align-items:center;
flex-wrap:wrap;
gap:8px;
padding:10px 16px;
border-bottom:1px solid var(--border)
}
#account{flex:1;color:var(--muted)}
#messages{
flex:1;
overflow:auto;
padding:20px max(16px,calc((100% - 850px)/2))
}
.welcome{text-align:center;margin:12vh auto 30px}
.welcome h1{font-size:clamp(34px,6vw,55px)}
.welcome p{color:var(--muted)}
.msg{
margin:14px 0;
padding:16px;
border:1px solid var(--border);
border-radius:18px;
background:var(--panel);
white-space:pre-wrap;
overflow-wrap:anywhere;
line-height:1.6
}
.msg.user{margin-left:12%;background:#6145c9;color:white}
.msg.assistant{margin-right:5%}
.label{display:block;font-size:12px;font-weight:bold;margin-bottom:7px}
.speak{font-size:12px;margin-top:10px}
#composer{width:min(850px,100%);margin:auto;padding:12px 16px 18px}
.inputbox{background:var(--panel);border:1px solid var(--border);padding:10px;border-radius:20px}
textarea{resize:vertical;min-height:55px;border:0;background:transparent}
.actions{display:flex;gap:8px;flex-wrap:wrap}
#send{margin-left:auto}
#status,#fileName,#authError{font-size:13px;color:var(--muted);padding:5px}
#status{text-align:center}
[hidden]{display:none!important}
</style>
</head>
<body>
<div id="app">
<header>
<div class="brand">ADSXORA <span>AI</span></div>
<button id="theme">Light / Dark</button>
</header>

<section id="auth">
<h2 id="authTitle">Welcome to ADSXORA AI</h2>
<p>Sign in to your AI assistant.</p>
<input id="name" placeholder="Full name" hidden>
<input id="email" type="email" placeholder="Email">
<input id="password" type="password" placeholder="Password">
<button id="authSubmit" class="primary">Login</button>
<button id="switchAuth">Create account</button>
<div id="authError"></div>
</section>

<main id="chatApp" hidden>
<div id="toolbar">
<span id="account"></span>
<button id="newChat">Clear chat</button>
<button id="logout">Logout</button>
</div>
<div id="messages"></div>
<div id="composer">
<div class="inputbox">
<textarea id="prompt" placeholder="Message ADSXORA AI..."></textarea>
<div id="fileName"></div>
<div class="actions">
<input id="file" type="file"
accept="image/png,image/jpeg,image/webp,application/pdf,text/plain" hidden>
<button id="attach">Attach</button>
<button id="mic">Voice</button>
<button id="send" class="primary">Send</button>
</div>
</div>
<div id="status"></div>
</div>
</main>
</div>

<script>
const $=id=>document.getElementById(id);
let registering=false,busy=false;

async function api(url,data,method="POST"){
const options={method};
if(data instanceof FormData)options.body=data;
else if(data!==undefined){
options.headers={"Content-Type":"application/json"};
options.body=JSON.stringify(data);
}
const response=await fetch(url,options);
const result=await response.json();
if(!response.ok)throw new Error(result.error||"Request failed");
return result;
}

$("theme").onclick=()=>{
document.body.classList.toggle("light");
localStorage.setItem("adsxora-theme",
document.body.classList.contains("light")?"light":"dark");
};
if(localStorage.getItem("adsxora-theme")==="light")
document.body.classList.add("light");

function welcome(){
$("messages").innerHTML=
'<div class="welcome"><h1>ADSXORA AI</h1>'+
'<p>Your multilingual AI assistant.</p></div>';
}

function addMessage(role,content){
const container=$("messages");
container.querySelector(".welcome")?.remove();
const box=document.createElement("div");
box.className="msg "+role;
const label=document.createElement("span");
label.className="label";
label.textContent=role==="user"?"You":"ADSXORA AI";
const body=document.createElement("div");
body.textContent=content;
box.append(label,body);
if(role==="assistant"){
const button=document.createElement("button");
button.className="speak";
button.textContent="Read aloud";
button.onclick=()=>{
if(!("speechSynthesis"in window))return;
speechSynthesis.cancel();
speechSynthesis.speak(new SpeechSynthesisUtterance(content));
};
box.append(button);
}
container.append(box);
container.scrollTop=container.scrollHeight;
}

async function refresh(){
const result=await api("/me",undefined,"GET");
const user=result.user;
$("auth").hidden=!!user;
$("chatApp").hidden=!user;
if(!user)return;
$("account").textContent=user.name+" · "+user.plan;
const history=await api("/history",undefined,"GET");
welcome();
history.messages.forEach(m=>addMessage(m.role,m.content));
}

$("switchAuth").onclick=()=>{
registering=!registering;
$("name").hidden=!registering;
$("authTitle").textContent=registering?
"Create your account":"Welcome to ADSXORA AI";
$("authSubmit").textContent=registering?"Register":"Login";
$("switchAuth").textContent=registering?
"Already registered? Login":"Create account";
$("authError").textContent="";
};

$("authSubmit").onclick=async()=>{
try{
$("authSubmit").disabled=true;
await api(registering?"/register":"/login",{
name:$("name").value,
email:$("email").value,
password:$("password").value
});
$("password").value="";
await refresh();
}catch(e){
$("authError").textContent=e.message;
}finally{
$("authSubmit").disabled=false;
}
};

$("logout").onclick=async()=>{
if(busy)return;
await api("/logout",{});
await refresh();
};

$("newChat").onclick=async()=>{
if(busy)return;
if(!confirm("Delete your chat history?"))return;
await api("/clear",{});
welcome();
};

$("attach").onclick=()=>$("file").click();
$("file").onchange=()=>$("fileName").textContent=
$("file").files[0]?.name||"";

async function sendMessage(){
if(busy)return;
const message=$("prompt").value.trim();
const file=$("file").files[0];
if(!message&&!file)return;
busy=true;
$("send").disabled=true;
$("status").textContent="ADSXORA AI is thinking...";
const form=new FormData();
form.append("message",message);
if(file)form.append("file",file);
addMessage("user",message+(file?"\\n[Attachment: "+file.name+"]":""));
$("prompt").value="";
$("file").value="";
$("fileName").textContent="";
try{
const result=await api("/chat",form);
addMessage("assistant",result.answer);
$("status").textContent="";
}catch(e){
$("status").textContent=e.message;
$("prompt").value=message;
}finally{
busy=false;
$("send").disabled=false;
$("prompt").focus();
}
}

$("send").onclick=sendMessage;
$("prompt").addEventListener("keydown",e=>{
if(e.key==="Enter"&&!e.shiftKey&&!e.isComposing){
e.preventDefault();
sendMessage();
}
});

$("mic").onclick=()=>{
const Recognition=window.SpeechRecognition||
window.webkitSpeechRecognition;
if(!Recognition){
$("status").textContent="Voice input is not supported in this browser.";
return;
}
const recognition=new Recognition();
recognition.lang="hi-IN";
recognition.onstart=()=>$("status").textContent="Listening...";
recognition.onresult=e=>{
$("prompt").value+=e.results[0][0].transcript;
};
recognition.onend=()=>$("status").textContent="";
recognition.onerror=()=>$("status").textContent="Voice input unavailable.";
recognition.start();
};

refresh().catch(e=>$("authError").textContent=e.message);
</script>
</body>
</html>`);
});

app.use((error, req, res, next) => {
  console.error(error.message);
  res.status(400).json({
    error: error.message || "Request failed."
  });
});

app.listen(PORT, () => {
  console.log("ADSXORA AI running on port " + PORT);
});
