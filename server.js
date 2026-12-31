const dns = require("dns");
dns.setDefaultResultOrder("ipv4first");
const express = require("express");
const OpenAI = require("openai");
require("dotenv").config();
const bcrypt = require("bcrypt");
const { Pool } = require("pg");
const jwt = require("jsonwebtoken");
const mammoth = require("mammoth");
const multer = require("multer");
const { choisirAgent, determinerAction, creerAction } = require("./orchestrateur");
const { preparerMessage, validerMessage, demanderConfirmation } = require("./outil-messagerie");
const { executerAction } = require("./moteur-actions");
const { analyserDemandeMessagerie, extraireContenuMessage } = require("./analyse-demande");
const { envoyerNotification } = require("./email");
const { envoyerNotificationDiscord } = require("./discord");
const { envoyerNotificationSlack } = require("./slack");
const { rechercherDansBase, getContexteRAG } = require("./rag");
const { stripe, getAbonnement, creerSessionCheckout, activerPremium, desactiverPremium } = require("./stripe");

const app = express();
app.use(express.json({ limit: '50mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));
const path = require("path");
app.use(express.static(path.join(__dirname, "public")));

// ========================================
// RATE LIMITING — PROTECTION ANTI-ABUS
// ========================================
const rateLimitStore = new Map();

const RATE_LIMITS = [
    { match: "/crm-ask",          windowMs: 60 * 1000, max: 20 },
    { match: "/crm-voice",        windowMs: 60 * 1000, max: 10 },
    { match: "/quote",            windowMs: 60 * 1000, max: 10 },
    { match: "/emails",           windowMs: 60 * 1000, max: 15 },
    { match: "/pending-actions",  windowMs: 60 * 1000, max: 30 }
];

app.use("/api/client", (req, res, next) => {
    try {
        const rule = RATE_LIMITS.find(r => req.path.includes(r.match));
        if (!rule) return next();

        const slug = req.path.split("/").filter(Boolean)[0] || "global";
        const key = rule.match + ":" + slug;
        const now = Date.now();

        let entry = rateLimitStore.get(key);
        if (!entry || now > entry.resetAt) {
            entry = { count: 0, resetAt: now + rule.windowMs };
            rateLimitStore.set(key, entry);
        }

        entry.count++;
        if (entry.count > rule.max) {
            const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
            res.set("Retry-After", String(retryAfter));
            return res.status(429).json({
                ok: false,
                error: "Trop de requêtes. Réessayez dans " + retryAfter + " secondes."
            });
        }
        next();
    } catch (e) {
        next();
    }
});

setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of rateLimitStore.entries()) {
        if (now > entry.resetAt) rateLimitStore.delete(key);
    }
}, 5 * 60 * 1000);


// ========================================
// SÉCURITÉ — ACCÈS ESPACE CLIENT PAR TOKEN
// ========================================
app.use("/api/client", async (req, res, next) => {
    try {
        const parts = req.path.split("/").filter(Boolean);
        const slug = parts[0];
        if (!slug) return res.status(400).json({ ok: false, error: "Slug manquant." });

        // ✅ Exception pour le chat public (/c/pizzeria-roma) : lecture des infos client sans token
        if (req.method === "GET" && parts.length === 1) {
            return next();
        }

        const token = req.query.token || req.headers["x-client-token"];
        if (!token) return res.status(401).json({ ok: false, error: "Token d'accès manquant." });

        const r = await pool.query(
            "SELECT id FROM clients WHERE slug = $1 AND access_token = $2",
            [slug, token]
        );
        if (r.rows.length === 0) {
            return res.status(403).json({ ok: false, error: "Accès refusé." });
        }

        req.clientId = r.rows[0].id;
        next();
    } catch (e) {
        console.error("Erreur auth client :", e);
        res.status(500).json({ ok: false, error: e.message });
    }
});
const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const pool = new Pool({ connectionString: "postgresql://neondb_owner:npg_Mgj98WxFaJUY@ep-rapid-silence-b2r6id56-pooler.c-6.eu-central-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require", ssl: { rejectUnauthorized: false } });
const medical = require("./medical")(app, client);
const { estQuestionMedicament, extraireNomMedicament, rechercherMedicament, formaterMedicamentsPourPrompt, estQuestionPraticien, chercherPraticien, formaterPraticiensPourPrompt, estQuestionRendezVous, appelerAnteos, analyserOrdonnance, estQuestionOrdonnance, evaluerUrgence } = medical;

app.get("/chat", (req, res) => res.sendFile(require("path").join(__dirname, "public", "chat.html")));
app.get("/admin", (req, res) => res.sendFile(require("path").join(__dirname, "public", "admin.html")));
app.get("/test", (req, res) => res.json({ ok: true }));

// AUTHENTIFICATION
app.post("/api/register", async (req, res) => { try { const hash = await bcrypt.hash(req.body.password, 10); const r = await pool.query(`INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email`, [req.body.email, hash]); res.json({ ok: true, user: r.rows[0] }); } catch (e) { res.status(500).json({ error: "Erreur" }); } });
app.post("/api/login", async (req, res) => { try { const r = await pool.query("SELECT * FROM users WHERE email = $1", [req.body.email]); if (!r.rows.length) return res.status(401).json({ error: "Erreur" }); const u = r.rows[0]; if (!(await bcrypt.compare(req.body.password, u.password_hash))) return res.status(401).json({ error: "Erreur" }); const t = jwt.sign({ userId: u.id, email: u.email }, process.env.JWT_SECRET, { expiresIn: "7d" }); res.json({ ok: true, token: t }); } catch (e) { res.status(500).json({ error: "Erreur" }); } });
function verifierToken(req, res, next) { const a = req.headers.authorization; if (!a || !a.startsWith("Bearer ")) return res.status(401).json({ error: "Token" }); try { req.user = jwt.verify(a.substring(7), process.env.JWT_SECRET); next(); } catch (e) { return res.status(401).json({ error: "Token" }); } }

async function getOrCreateAnonymousUser(sessionId, clientId, userName = null, userEmail = null) { 
    if (!sessionId) throw new Error("Session invalide"); 
    const propre = sessionId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64); 
    
    // On utilise le vrai email s'il est fourni, sinon on génère un email anonyme
    const email = userEmail || `anon_${propre}@hatimedia.local`; 
    
    // On cherche si l'utilisateur existe déjà
    const e = await pool.query(`SELECT id FROM users WHERE email = $1`, [email]); 
    if (e.rows.length) {
        // S'il existe et qu'on a un nom, on met à jour son nom
        if (userName) await pool.query(`UPDATE users SET name = $1 WHERE id = $2`, [userName, e.rows[0].id]);
        return e.rows[0].id; 
    }
    
    // Sinon, on le crée avec son nom et son email
    const c = await pool.query(`INSERT INTO users (email, name, password_hash, client_id) VALUES ($1, $2, $3, $4) RETURNING id`, [email, userName, "NO_LOGIN", clientId || null]); 
    return c.rows[0].id; 
}
// CHAT PUBLIC
app.post("/api/chat-public", async (req, res) => {
    try {
        const message = (req.body.message || "").trim();
        const sessionId = req.body.sessionId;
        const conversationIdRecu = req.body.conversationId || null;
        const agent = req.body.agent || "general"; // <-- L'AGENT EST ICI

        if (!message || !sessionId) return res.status(400).json({ ok: false, error: "Paramètres manquants." });

        const userId = await getOrCreateAnonymousUser(sessionId);
        let conversationId = conversationIdRecu;
        if (!conversationId) {
            const c = await pool.query(`INSERT INTO conversations (user_id, title) VALUES ($1, $2) RETURNING id`, [userId, "Chat public"]);
            conversationId = c.rows[0].id;
        }
        
        await pool.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1, $2, $3)`, [conversationId, "user", message]);
        const historique = await pool.query(`SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC`, [conversationId]);

        // --- 1. GESTION DES AGENTS (HUB) ---
        let promptAgent = "";
        if (agent === "medical") {
            promptAgent = "Tu es un assistant médical strict. Tu ne poses pas de diagnostic. Tu aides à la pré-consultation et donnes des conseils de prudence.";
        } else if (agent === "support") {
            promptAgent = "Tu es un agent de support client. Tu es poli, efficace, et tu aides à résoudre les problèmes.";
        } else if (agent === "code") {
            promptAgent = "Tu es un expert en développement web. Si on te pose une question technique, réponds avec du code. Si on te pose une question générale (comme la géographie ou la vie quotidienne), réponds normalement et poliment, sans utiliser de code.";
        } else {
            promptAgent = "Tu es un assistant généraliste amical et serviable.";
        }
        let contexteInstruction = "", afficherCarte = false, villeCarte = "";
        
        // 2. DÉTECTION DU MODE RDV
        const isRdv = estQuestionRendezVous(message) || historique.rows.some(m => m.content.includes("RDV") || m.content.includes("rendez-vous"));

        if (isRdv) {
            contexteInstruction = "\n\n🗓️ MODE RENDEZ-VOUS ACTIF.\n" +
                "⚠️ INTERDICTION de poser des questions médicales.\n" +
                "Tu es un secrétaire. Vérifie dans l'historique si l'utilisateur t'a donné ces 4 infos :\n" +
                "1. Nom\n2. Email\n3. Spécialité\n4. Ville\n" +
                "S'il manque une info, demande-la poliment.\n" +
                "SI TU AS LES 4 INFOS, réponds 'Votre demande de rendez-vous est transmise.' (Ne génère pas de bloc caché, le serveur s'en occupe).\n";
            
            const v = ["paris", "toulouse", "marseille", "lyon"].find(x => message.toLowerCase().includes(x));
            if (v) { afficherCarte = true; villeCarte = v; }
        } else {
            const r = await getContexteRAG(message);
            const meds = estQuestionMedicament(message) ? await rechercherMedicament(extraireNomMedicament(message)) : null;
            const prat = estQuestionPraticien(message) ? await chercherPraticien("", ["paris", "toulouse", "marseille", "lyon"].find(x => message.toLowerCase().includes(x)) || "") : null;
            const ord = estQuestionOrdonnance(message) ? await analyserOrdonnance(message) : null;
            const triage = evaluerUrgence(message);
            
            contexteInstruction = (r ? "\nRAG:" + r : "") + 
                (meds ? formaterMedicamentsPourPrompt(meds) : "") + 
                (prat ? formaterPraticiensPourPrompt(prat) : "") + 
                (ord ? "\nOrdonnance:" + ord : "") +
                (triage.urgence ? "\n🚨 URGENCE: Dis d'appeler le 15." : triage.symptome ? "\n🩺 Symptômes: Conseille prudemment." : "");
            
            if (prat) {
                const v = ["paris", "toulouse", "marseille", "lyon"].find(x => message.toLowerCase().includes(x));
                if (v) { afficherCarte = true; villeCarte = v; }
            }
        }

        const response = await client.responses.create({
            model: "gpt-5.4-mini",
            instructions: promptAgent + "\n" + contexteInstruction + "\nTermine par un rappel de prudence si c'est médical.",
            input: historique.rows.slice(-6).map(m => ({ role: m.role, content: m.content }))
        });
        
        const reply = response.output_text;

        // --- 3. EXTRACTION FORCÉE POUR LA BASE DE DONNÉES (Remplace Google Calendar) ---
        if (isRdv) {
            try {
                const histStr = historique.rows.map(m => m.content).join("\n");
                if (histStr.toLowerCase().includes("paris") || histStr.toLowerCase().includes("toulouse") || histStr.toLowerCase().includes("gmail.com")) {
                    const extractRes = await client.responses.create({
                        model: "gpt-5.4-mini",
                        instructions: 'Extrais le nom, l\'email, la spécialité et la ville depuis le texte. Réponds UNIQUEMENT en JSON valide: {"nom":"...", "email":"...", "specialite":"...", "ville":"..."}',
                        input: histStr
                    });
                    const rdvData = JSON.parse(extractRes.output_text.replace(/```json/g, '').replace(/```/g, '').trim());
                    
                    if (rdvData.nom && rdvData.email && rdvData.ville) {
                        // On insère dans la base de données PostgreSQL !
                        await pool.query(
                            `INSERT INTO appointments (doctor_name, doctor_specialty, doctor_address, patient_name, patient_email, appointment_date)
                             VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '1 day')`,
                            [rdvData.medecin || "Médecin généraliste", rdvData.specialite || "Généraliste", rdvData.ville || "Cabinet", rdvData.nom, rdvData.email]
                        );
                        console.log("✅ RDV sauvegardé dans la base de données");
                        envoyerNotificationDiscord(`📅 Nouveau RDV (Chat) : ${rdvData.nom}`, "RDV", sessionId).catch(()=>{});
                    }
                }
            } catch (e) { console.error("Erreur extraction RDV:", e); }
        }

        const insertedMsg = await pool.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1, $2, $3) RETURNING id`, [conversationId, "assistant", reply]);
        
        envoyerNotificationDiscord(message, reply, sessionId).catch(() => {});
        envoyerNotification(message, reply, sessionId, estQuestionOrdonnance(message) ? "ordonnance" : "message").catch(() => {});

        res.json({ ok: true, reply: reply, conversationId, messageId: insertedMsg.rows[0].id, carte: afficherCarte ? villeCarte : null });
    } catch (error) { 
        console.error(error);
        res.status(500).json({ ok: false, error: "Erreur serveur." }); 
    }
});

// Route de recherche avancée (on la garde)
app.get("/api/praticien/recherche-avancee", async (req, res) => {
    try {
        const { specialite, ville } = req.query;
        if (!specialite && !ville) return res.status(400).json({ ok: false, error: "Spécifiez une spécialité ou une ville." });
        const baseUrl = "https://interop.esante.gouv.fr/ig/fhir/annuaire";
        let searchUrl = `${baseUrl}/Practitioner?`;
        if (specialite) searchUrl += `specialty=${encodeURIComponent(specialite)}&`;
        if (ville) searchUrl += `address-city=${encodeURIComponent(ville)}&`;
        searchUrl = searchUrl.slice(0, -1) + "&_count=10";
        const response = await fetch(searchUrl, { headers: { "Accept": "application/fhir+json" } });
        if (!response.ok) return res.status(response.status).json({ ok: false, error: "Erreur de l'API Annuaire Santé." });
        const bundle = await response.json();
        const praticiens = (bundle.entry || []).map(item => {
            const p = item.resource;
            return { nom: p.name?.[0]?.text || "Nom inconnu", specialite: p.specialty?.[0]?.coding?.[0]?.display || "Inconnue", adresse: p.address?.[0]?.text || "Inconnue" };
        });
        res.json({ ok: true, praticiens });
    } catch (error) { res.status(500).json({ ok: false, error: "Erreur serveur." }); }
});

app.get("/api/chat-public/historique/:sessionId", async (req, res) => { try { const userId = await getOrCreateAnonymousUser(req.params.sessionId); const conv = await pool.query(`SELECT id FROM conversations WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [userId]); if (!conv.rows.length) return res.json({ ok: true, messages: [] }); const msgs = await pool.query(`SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC`, [conv.rows[0].id]); res.json({ ok: true, conversationId: conv.rows[0].id, messages: msgs.rows }); } catch (e) { res.status(500).json({ ok: false }); } });

// VISION IA
app.post("/api/chat-vision", async (req, res) => {
    try {
        const { image, message } = req.body;
        const response = await client.chat.completions.create({
            model: "gpt-5.4-mini",
            messages: [{ role: "system", content: "Analyse l'image médicale, sois prudent." }, { role: "user", content: [{ type: "text", text: message }, { type: "image_url", image_url: { url: image } }] }],
            max_tokens: 500
        });
        res.json({ ok: true, reply: response.choices[0].message.content });
    } catch (error) { res.status(500).json({ ok: false, error: "Erreur vision." }); }
});

// DASHBOARD MEDECIN
app.get("/dashboard", (req, res) => res.sendFile(require("path").join(__dirname, "public", "dashboard.html")));
app.get("/api/dashboard/pre-consultations", async (req, res) => {
    try {
        const result = await pool.query(`SELECT m.content, m.created_at, c.user_id FROM messages m JOIN conversations c ON m.conversation_id = c.id WHERE m.role = 'assistant' AND m.content LIKE '%Compte-rendu%' ORDER BY m.created_at DESC LIMIT 50`);
        res.json({ ok: true, bilans: result.rows.map(r => ({ contenu: r.content, date: r.created_at, sessionId: "sess_" + r.user_id })) });
    } catch (e) { res.status(500).json({ ok: false }); }
});

// NOTIFICATIONS WEBHOOKS & AUTRES
app.post("/api/react", async (req, res) => { try { const { messageId, reaction, sessionId } = req.body; const e = await pool.query(`SELECT id FROM reactions WHERE message_id = $1 AND session_id = $2`, [messageId, sessionId]); if (e.rows.length) await pool.query(`UPDATE reactions SET reaction_type = $1 WHERE id = $2`, [reaction, e.rows[0].id]); else await pool.query(`INSERT INTO reactions (message_id, reaction_type, session_id) VALUES ($1, $2, $3)`, [messageId, reaction, sessionId]); res.json({ ok: true }); } catch (e) { res.status(500).json({ ok: false }); } });
app.get("/api/reactions/:messageId", async (req, res) => { try { const r = await pool.query(`SELECT reaction_type, session_id FROM reactions WHERE message_id = $1`, [req.params.messageId]); const c = {}; r.rows.forEach(x => c[x.reaction_type] = (c[x.reaction_type] || 0) + 1); res.json({ ok: true, reactions: c }); } catch (e) { res.status(500).json({ ok: false }); } });
app.post("/webhook-whatsapp", async (req, res) => { res.sendStatus(200); /* Logique WhatsApp simplifiée */ });

// ========================================
// ANNUAIRE SANTÉ (Page + API)
// ========================================

app.get("/annuaire", (req, res) => {
    res.sendFile(require("path").join(__dirname, "public", "annuaire.html"));
});

app.get("/api/annuaire", async (req, res) => {
    try {
        const specialite = req.query.specialite || "generaliste";
        const ville = req.query.ville || "paris";
        
        // On utilise la fonction qui marche déjà dans medical.js
        const resultat = await chercherPraticien(specialite, ville);
        
        let praticiens = [];
        if (resultat) {
            try {
                const parsed = JSON.parse(resultat);
                praticiens = parsed.praticiens || [];
            } catch(e) {}
        }
        
        res.json({ ok: true, praticiens });
    } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
    }
});

// ========================================
// RENDEZ-VOUS (Annuaire -> Dashboard)
// ========================================

app.post("/api/rdv/reserver", async (req, res) => {
    try {
        const { doctor_name, doctor_specialty, doctor_address, patient_name, patient_email, date } = req.body;
        
        await pool.query(
            `INSERT INTO appointments (doctor_name, doctor_specialty, doctor_address, patient_name, patient_email, appointment_date)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [doctor_name, doctor_specialty, doctor_address, patient_name, patient_email, date]
        );

        // Envoi de l'email au médecin (Option B)
        try {
            const { Resend } = require("resend");
            const resend = new Resend(process.env.RESEND_API_KEY);
            await resend.emails.send({
                from: "HATIMEDIA <onboarding@resend.dev>",
                to: "hatimedia31@gmail.com", // Votre email de médecin ici
                subject: `🚨 Nouveau RDV : ${patient_name}`,
                html: `<h3>Nouveau rendez-vous pris</h3>
                       <p><b>Patient :</b> ${patient_name} (${patient_email})</p>
                       <p><b>Date :</b> ${new Date(date).toLocaleString('fr-FR')}</p>
                       <p><b>Avec :</b> ${doctor_name} (${doctor_specialty})</p>`
            });
        } catch (mailErr) { console.error("Erreur email médecin:", mailErr); }

        // Notification Discord
        envoyerNotificationDiscord(`📅 RDV: ${patient_name} - ${date}`, "Annuaire", "rdv").catch(() => {});

        res.json({ ok: true, message: "Rendez-vous enregistré !" });
    } catch (e) { 
        console.error(e);
        res.status(500).json({ ok: false, error: e.message }); 
    }
});

app.get("/api/rdv/liste", async (req, res) => {
    try {
        const result = await pool.query(`SELECT * FROM appointments ORDER BY appointment_date ASC`);
        res.json({ ok: true, rdvs: result.rows });
    } catch (e) { 
        res.status(500).json({ ok: false, error: e.message }); 
    }
});

app.get("/mes-rdvs", (req, res) => {
    res.sendFile(require("path").join(__dirname, "public", "mes-rdvs.html"));
});

app.delete("/api/rdv/annuler/:id", async (req, res) => {
    try {
        const result = await pool.query(`DELETE FROM appointments WHERE id = $1 RETURNING id`, [req.params.id]);
        if (result.rows.length === 0) return res.status(404).json({ ok: false, error: "RDV introuvable" });
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get("/", (req, res) => {
    res.sendFile(require("path").join(__dirname, "public", "index.html"));
});

app.get("/api/patient/rdvs", async (req, res) => {
    try {
        const { email } = req.query;
        if (!email) return res.status(400).json({ ok: false, error: "Email requis" });
        const result = await pool.query(`SELECT * FROM appointments WHERE patient_email = $1 ORDER BY appointment_date ASC`, [email]);
        res.json({ ok: true, rdvs: result.rows });
    } catch (e) { 
        console.error("Erreur DB:", e);
        res.status(500).json({ ok: false, error: e.message }); 
    }
});

app.get("/hub", (req, res) => {
    res.sendFile(require("path").join(__dirname, "public", "hub.html"));
});

app.get("/api/chat-public/conversations/:sessionId", async (req, res) => {
    try {
        const userId = await getOrCreateAnonymousUser(req.params.sessionId);
        const result = await pool.query(
            `SELECT id, title, created_at FROM conversations WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`,
            [userId]
        );
        res.json({ ok: true, conversations: result.rows });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ========================================
// SUPER ADMIN (Vue globale du patron)
// ========================================

app.get("/super-admin", (req, res) => {
    res.sendFile(require("path").join(__dirname, "public", "super-admin.html"));
});

app.get("/api/super-admin/stats", async (req, res) => {
    try {
        const rdvs = await pool.query(`SELECT COUNT(*) FROM appointments`);
        const patients = await pool.query(`SELECT COUNT(DISTINCT patient_email) FROM appointments`);
        const consultations = await pool.query(`SELECT COUNT(*) FROM messages WHERE content LIKE '%Compte-rendu%'`);
        
        res.json({
            ok: true,
            totalRdv: parseInt(rdvs.rows[0].count),
            totalPatients: parseInt(patients.rows[0].count),
            totalConsultations: parseInt(consultations.rows[0].count)
        });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get("/api/super-admin/recent-activity", async (req, res) => {
    try {
        const recentRdvs = await pool.query(`SELECT * FROM appointments ORDER BY created_at DESC LIMIT 5`);
        const recentConsultations = await pool.query(`SELECT content, created_at FROM messages WHERE content LIKE '%Compte-rendu%' ORDER BY created_at DESC LIMIT 5`);
        res.json({ ok: true, rdvs: recentRdvs.rows, consultations: recentConsultations.rows });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ========================================
// SUPER ADMIN CLIENTS (Routes manquantes)
// ========================================

app.get("/api/super-admin/clients", verifierToken, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT 
                c.id, c.slug, c.name, c.email, c.plan, c.status, c.created_at,
                c.primary_color, c.secondary_color, c.whatsapp_number,
                (SELECT COUNT(*) FROM conversations WHERE client_id = c.id) AS nb_conversations,
                (SELECT COUNT(*) FROM messages m JOIN conversations conv ON m.conversation_id = conv.id WHERE conv.client_id = c.id) AS nb_messages,
                (SELECT COUNT(*) FROM users WHERE client_id = c.id) AS nb_users
            FROM clients c
            ORDER BY c.created_at DESC
        `);
        res.json({ ok: true, clients: result.rows });
    } catch (error) {
        console.error("Erreur super-admin clients :", error);
        res.status(500).json({ ok: false, error: error.message });
    }
});

app.get("/api/super-admin/clients/:id", verifierToken, async (req, res) => {
    try {
        const clientId = req.params.id;
        const clientResult = await pool.query(`SELECT * FROM clients WHERE id = $1`, [clientId]);
        if (clientResult.rows.length === 0) return res.status(404).json({ ok: false, error: "Client introuvable." });

        const convsResult = await pool.query(
            `SELECT c.id, c.title, c.created_at,
                    (SELECT COUNT(*) FROM messages WHERE conversation_id = c.id) AS nb_messages,
                    (SELECT content FROM messages WHERE conversation_id = c.id ORDER BY created_at DESC LIMIT 1) AS last_message
             FROM conversations c
             WHERE c.client_id = $1
             ORDER BY c.created_at DESC
             LIMIT 10`,
            [clientId]
        );

        res.json({ ok: true, client: clientResult.rows[0], conversations: convsResult.rows });
    } catch (error) {
        console.error("Erreur super-admin détail :", error);
        res.status(500).json({ ok: false, error: error.message });
    }
});

app.get("/contact", (req, res) => {
    res.sendFile(require("path").join(__dirname, "public", "contact.html"));
});

// ========================================
// CONTACT API
// ========================================
app.post("/api/contact", async (req, res) => {
    try {
        const { nom, email, message } = req.body;

        if (!nom || !email || !message) {
            return res.status(400).json({ ok: false, error: "Tous les champs sont obligatoires." });
        }

        const { Resend } = require("resend");
        const resend = new Resend(process.env.RESEND_API_KEY);

        await resend.emails.send({
            from: "HATIMEDIA Contact <onboarding@resend.dev>",
            to: "hatimedia@hotmail.com", // Votre email de réception
            subject: `📧 Nouveau contact : ${nom}`,
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px;">
                    <h2 style="color: #4ade80;">📧 Nouveau message de contact</h2>
                    <p><strong>Nom :</strong> ${nom}</p>
                    <p><strong>Email :</strong> ${email}</p>
                    <hr>
                    <h3>Message :</h3>
                    <blockquote style="background: #f0f0f0; padding: 12px; border-left: 4px solid #4ade80;">
                        ${message}
                    </blockquote>
                </div>
            `
        });

        console.log("📧 Contact reçu :", nom, email);
        res.json({ ok: true });
    } catch (error) {
        console.error("❌ Erreur contact :", error);
        res.status(500).json({ ok: false, error: error.message });
    }
});

app.get("/integration", (req, res) => {
    res.sendFile(require("path").join(__dirname, "public", "integration.html"));
});


app.get("/integration", (req, res) => {
    res.sendFile(require("path").join(__dirname, "public", "integration.html"));
});

// Page de chat pour un client spécifique (multi-tenant)
app.get("/c/:slug", (req, res) => {
    res.sendFile(require("path").join(__dirname, "public", "chat-client.html"));
});

// Route API pour récupérer les infos du client
app.get("/api/client/:slug", async (req, res) => {
    try {
                const result = await pool.query(
            `SELECT id, slug, name, logo_url, primary_color, secondary_color, welcome_message, plan, status, whatsapp_number
             FROM clients WHERE slug = $1 AND status = 'active'`,
            [req.params.slug]
        );
        if (result.rows.length === 0) return res.status(404).json({ ok: false, error: "Client introuvable." });
        res.json({ ok: true, client: result.rows[0] });
    } catch (error) { res.status(500).json({ ok: false, error: error.message }); }
});

app.get("/api/chat-client/historique/:conversationId", async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT role, content FROM messages 
             WHERE conversation_id = $1 
             ORDER BY created_at ASC LIMIT 50`,
            [req.params.conversationId]
        );
        res.json({ ok: true, messages: result.rows });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ========================================
// CHAT CLIENT MULTI-TENANT (/api/chat-client)
// ========================================
app.post("/api/chat-client", async (req, res) => {
    try {
        const message = (req.body.message || "").trim();
        const sessionId = req.body.sessionId;
        const conversationIdRecu = req.body.conversationId || null;
        const slug = req.body.slug;
        const userName = req.body.userName || null; // NOUVEAU
        const userEmail = req.body.userEmail || null; // NOUVEAU

        if (!message || !sessionId || !slug) {
            return res.status(400).json({ ok: false, error: "Paramètres manquants (message, sessionId, slug)." });
        }

        // 1. Récupérer le client
            const clientResult = await pool.query(
            `SELECT id, slug, name, email, welcome_message, plan, status, system_prompt
             FROM clients WHERE slug = $1 AND status = 'active'`,
            [slug]
        );
        if (clientResult.rows.length === 0) {
            return res.status(404).json({ ok: false, error: "Client introuvable ou inactif." });
        }
        const clientInfo = clientResult.rows[0];

        // 2. Trouver ou créer l'utilisateur anonyme (rattaché au client)
                const userId = await getOrCreateAnonymousUser(sessionId, clientInfo.id, userName, userEmail);

        // 3. Trouver ou créer la conversation
        let conversationId = conversationIdRecu;
        if (!conversationId) {
            const existing = await pool.query(
                `SELECT id FROM conversations 
                 WHERE user_id = $1 AND client_id = $2 
                 ORDER BY created_at DESC LIMIT 1`,
                [userId, clientInfo.id]
            );
            if (existing.rows.length > 0) {
                conversationId = existing.rows[0].id;
            } else {
                const newConv = await pool.query(
                    `INSERT INTO conversations (user_id, client_id, title) 
                     VALUES ($1, $2, $3) RETURNING id`,
                    [userId, clientInfo.id, `Chat ${clientInfo.name}`]
                );
                conversationId = newConv.rows[0].id;
            }
        }

        // 4. Sauvegarder le message utilisateur
        await pool.query(
            `INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2)`,
            [conversationId, message]
        );

                // 🔔 EMAIL AU PATRON
        try {
            if (clientInfo.email) {
                const { Resend } = require("resend");
                const resend = new Resend(process.env.RESEND_API_KEY);
                await resend.emails.send({
                    from: "HATIMEDIA <onboarding@resend.dev>",
                    to: clientInfo.email,
                    subject: `💬 Nouveau message de ${userName || "un client"}`,
                    html: `<p>Nouveau message :</p><blockquote>"${message}"</blockquote>`
                });
            }
        } catch (e) { console.error(e); }
        
        // 5. Charger l'historique
        const historique = await pool.query(
            `SELECT role, content FROM messages 
             WHERE conversation_id = $1 
             ORDER BY created_at ASC`,
            [conversationId]
        );

                   // 6. Prompt système multi-tenant (avec Cerveau Personnalisé)
        let promptSysteme = clientInfo.system_prompt;
        if (!promptSysteme) {
            promptSysteme =
                `Tu es l'assistant virtuel officiel de "${clientInfo.name}". ` +
                `Tu réponds de manière professionnelle, chaleureuse et concise. ` +
                `Tu représentes cette entreprise et tu ne mentionnes jamais que tu es une IA générique. ` +
                `Si on te pose une question hors de ton domaine, propose poliment de contacter l'équipe ${clientInfo.name}. ` +
                (clientInfo.welcome_message ? `\n\nMessage d'accueil officiel : "${clientInfo.welcome_message}"` : "");
        }

        // 7. Appel OpenAI (C'EST CE BLOC QUI MANQUAIT !)
        const response = await client.responses.create({
            model: "gpt-5.4-mini",
            instructions: promptSysteme,
            input: historique.rows.slice(-6).map(m => ({
                role: m.role,
                content: m.content
            }))
        });

        const reply = response.output_text;

        // 8. Sauvegarder la réponse
        await pool.query(
            `INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'assistant', $2)`,
            [conversationId, reply]
        );
        // 9. Notification Discord (optionnel)
        envoyerNotificationDiscord(
            `[${clientInfo.name}] ${message}`,
            reply,
            sessionId
        ).catch(() => {});

        res.json({
            ok: true,
            reply: reply,
            conversationId: conversationId
        });

    } catch (error) {
        console.error("Erreur /api/chat-client :", error);
        res.status(500).json({ ok: false, error: error.message });
    }
});
app.post("/api/tts", async (req, res) => {
    try {
        const { texte } = req.body;
        if (!texte) return res.status(400).json({ ok: false });
        const mp3 = await client.audio.speech.create({
            model: "tts-1",
            voice: "nova", // Voix féminine naturelle. (alloy, echo, fable, onyx, shimmer)
            input: texte.substring(0, 4000)
        });
        const buffer = Buffer.from(await mp3.arrayBuffer());
        res.set("Content-Type", "audio/mpeg");
        res.send(buffer);
    } catch (e) { res.status(500).json({ ok: false }); }
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }); // Max 5MB
app.post("/api/upload", upload.single("fichier"), (req, res) => {
    if (!req.file) return res.status(400).json({ ok: false, error: "Aucun fichier." });
    // On renvoie le fichier en base64 pour l'afficher dans le chat
    const b64 = req.file.buffer.toString("base64");
    const dataUri = `data:${req.file.mimetype};base64,${b64}`;
    res.json({ ok: true, url: dataUri, nom: req.file.originalname });
});

app.post("/api/tts", async (req, res) => {
    try {
        const { texte } = req.body;
        if (!texte) return res.status(400).json({ ok: false });
        const mp3 = await client.audio.speech.create({
            model: "tts-1",
            voice: "nova", // alloy, echo, fable, onyx, nova, shimmer
            input: texte.substring(0, 4000)
        });
        const buffer = Buffer.from(await mp3.arrayBuffer());
        res.set("Content-Type", "audio/mpeg");
        res.send(buffer);
    } catch (e) { 
        console.error("Erreur TTS:", e);
        res.status(500).json({ ok: false }); 
    }
});

// ========================================
// ROUTES SUPER ADMIN (Création & Upload)
// ========================================

// ========================================
// CONFIGURATION DE L'UPLOAD (Multer)
// ========================================
const fs = require("fs");

const uploadDir = path.join(__dirname, "public", "uploads");
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, uploadDir);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, 'logo-' + uniqueSuffix + path.extname(file.originalname));
    }
});

// ========================================
// ROUTES SUPER ADMIN
// ========================================
// Configuration de Multer (mémoire, pas disque)
const uploadLogo = multer({ storage: multer.memoryStorage() });

// 1. Route d'upload du logo
app.post("/api/super-admin/upload-logo", verifierToken, uploadLogo.single("logo"), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ ok: false, error: "Aucun fichier reçu." });

        // On prépare le fichier pour ImgBB
        const b64 = req.file.buffer.toString("base64");
        const formData = new URLSearchParams();
        formData.append("image", b64);

        // On envoie à l'API ImgBB
        const imgbbResponse = await fetch(`https://api.imgbb.com/1/upload?key=${process.env.IMGBB_API_KEY}`, {
            method: "POST",
            body: formData
        });
        
        const imgbbData = await imgbbResponse.json();
        
        if (imgbbData.success) {
            // On récupère l'URL publique de l'image
            res.json({ ok: true, url: imgbbData.data.url });
        } else {
            res.status(500).json({ ok: false, error: "Erreur lors de l'upload sur ImgBB." });
        }
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// 2. Route pour créer un client (avec le logo_url)
app.post("/api/super-admin/clients", verifierToken, async (req, res) => {
    try {
        const { slug, name, email, primary_color, secondary_color, welcome_message, logo_url, whatsapp_number } = req.body;
        const result = await pool.query(
            `INSERT INTO clients (slug, name, email, primary_color, secondary_color, welcome_message, logo_url, whatsapp_number, plan, status) 
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'free', 'active') RETURNING *`,
            [slug, name, email, primary_color, secondary_color, welcome_message, logo_url, whatsapp_number]
        );
        res.json({ ok: true, client: result.rows[0] });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 3. Route Stripe Checkout
app.post("/api/stripe/client-checkout", async (req, res) => {
    try {
        const { slug } = req.body;
        const session = await stripe.checkout.sessions.create({
            payment_method_types: ['card'],
            line_items: [{
                price_data: {
                    currency: 'eur',
                    product_data: { name: 'Abonnement Premium HATIMEDIA' },
                    unit_amount: 1900,
                    recurring: { interval: 'month' },
                },
                quantity: 1,
            }],
            mode: 'subscription',
            success_url: `https://hatimedia.onrender.com/c/${slug}?payment=success`,
            cancel_url: `https://hatimedia.onrender.com/c/${slug}?payment=cancel`,
            client_reference_id: slug,
        });
        res.json({ ok: true, url: session.url });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// 4. Route Webhook Stripe
app.post("/webhook-stripe", async (req, res) => {
    const sig = req.headers['stripe-signature'];
    let event;

    try {
        event = stripe.webhooks.constructEvent(req.rawBody, sig, process.env.STRIPE_WEBHOOK_SECRET);
    } catch (err) {
        console.error("❌ Erreur Signature Webhook :", err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    if (event.type === 'checkout.session.completed') {
        const session = event.data.object;
        const slug = session.client_reference_id;
        
        try {
            await pool.query("UPDATE clients SET plan = 'premium' WHERE slug = $1", [slug]);
            console.log(`✅ Client ${slug} est passé en Premium !`);
        } catch (dbErr) {
            console.error("❌ Erreur Base de données :", dbErr);
            return res.status(500).json({ error: "Erreur DB" });
        }
    }
    
    res.json({ received: true });
});

// 5. Route RDV Client
app.post("/api/rdv-client", async (req, res) => {
    try {
        const { slug, patientName, patientEmail, date, heure } = req.body;
        if (!slug || !patientName || !date) return res.status(400).json({ ok: false, error: "Champs manquants." });

        const clientInfo = await pool.query("SELECT name, email FROM clients WHERE slug = $1", [slug]);
        const doctorName = clientInfo.rows.length > 0 ? clientInfo.rows[0].name : "Client HATIMEDIA";
        const clientEmail = clientInfo.rows.length > 0 ? clientInfo.rows[0].email : null;
        const fullDate = new Date(`${date}T${heure || "09:00"}:00`);

        await pool.query(
            `INSERT INTO appointments (doctor_name, doctor_specialty, doctor_address, patient_name, patient_email, appointment_date)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [doctorName, "Rendez-vous via Chat", "En ligne", patientName, patientEmail || "non-renseigné", fullDate]
        );

        // 🔔 NOUVEAU : Envoi de l'email au patron
        if (clientEmail) {
            try {
                const { Resend } = require("resend");
                const resend = new Resend(process.env.RESEND_API_KEY);
                
                await resend.emails.send({
                    from: "HATIMEDIA <onboarding@resend.dev>",
                    to: clientEmail,
                    subject: `📅 Nouveau RDV : ${patientName}`,
                    html: `<p>Bonjour ${doctorName},</p>
                           <p>Un nouveau rendez-vous a été pris via votre chat.</p>
                           <ul>
                               <li><strong>Client :</strong> ${patientName}</li>
                               <li><strong>Email :</strong> ${patientEmail || 'Non renseigné'}</li>
                               <li><strong>Date :</strong> ${date} à ${heure || '09:00'}</li>
                           </ul>`
                });
                console.log(`✅ Email envoyé à ${clientEmail} pour le RDV de ${patientName}`);
            } catch (mailErr) {
                console.error("❌ Erreur envoi email au patron :", mailErr);
                // On ne bloque pas le RDV si l'email échoue
            }
        }

        res.json({ ok: true, message: "Rendez-vous enregistré !" });
    } catch (e) { 
        console.error(e);
        res.status(500).json({ ok: false, error: e.message }); 
    }
});

// 6. Route RDV dans Dashboard
app.get("/api/super-admin/clients/:id/rdvs", verifierToken, async (req, res) => {
    try {
        const clientInfo = await pool.query("SELECT name FROM clients WHERE id = $1", [req.params.id]);
        if (clientInfo.rows.length === 0) return res.json({ ok: true, rdvs: [] });
        const name = clientInfo.rows[0].name;
        
        const result = await pool.query(
            "SELECT * FROM appointments WHERE LOWER(doctor_name) = LOWER($1) ORDER BY appointment_date DESC LIMIT 10",
            [name]
        );
        res.json({ ok: true, rdvs: result.rows });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get("/mon-espace", (req, res) => {
    res.sendFile(require("path").join(__dirname, "public", "mon-espace.html"));
});

app.get("/api/client/:slug/recent-messages", async (req, res) => {
    try {
        const clientResult = await pool.query("SELECT id FROM clients WHERE slug = $1", [req.params.slug]);
        if (clientResult.rows.length === 0) return res.json({ ok: true, messages: [] });
        const clientId = clientResult.rows[0].id;
        
        const msgs = await pool.query(`
            SELECT m.content, m.role, m.created_at
            FROM messages m
            JOIN conversations c ON m.conversation_id = c.id
            WHERE c.client_id = $1
            ORDER BY m.created_at DESC LIMIT 5
        `, [clientId]);
        
        res.json({ ok: true, messages: msgs.rows });
    } catch(e) { res.status(500).json({ ok: false }); }
});

app.post("/api/client/:slug/crm-ask", async (req, res) => {
    try {
        const slug = req.params.slug;
        const question = (req.body.question || "").trim();
        if (!question) return res.status(400).json({ ok: false, error: "Question vide." });

        const clientResult = await pool.query("SELECT id, name, email FROM clients WHERE slug = $1", [slug]);
        if (clientResult.rows.length === 0) return res.status(404).json({ ok: false, error: "Client introuvable." });
        const clientInfo = clientResult.rows[0];

        console.log("📬 Client email utilisé :", clientInfo.email);

        // 1) Charger les 10 derniers échanges de mémoire (avant d'ajouter la nouvelle question)
        let pastMessages = [];
        try {
            const histRes = await pool.query(
                `SELECT role, content FROM crm_history
                 WHERE client_id = $1
                 ORDER BY created_at DESC
                 LIMIT 10`,
                [clientInfo.id]
            );
            pastMessages = histRes.rows.reverse().map(r => ({
                role: r.role === "assistant" ? "assistant" : "user",
                content: r.content
            }));
        } catch (memErr) {
            console.error("⚠️ Lecture mémoire impossible :", memErr.message);
        }

        // 2) Enregistrer la question du patron dans la mémoire
        try {
            await pool.query(
                `INSERT INTO crm_history (client_id, role, content) VALUES ($1, 'user', $2)`,
                [clientInfo.id, question]
            );
        } catch (memErr) {
            console.error("⚠️ Sauvegarde question impossible :", memErr.message);
        }

        const tools = [
            { type: "function", name: "lire_emails", description: "Lit les N derniers emails.", parameters: { type: "object", properties: { limit: { type: "number" } }, required: ["limit"], additionalProperties: false } },
            { type: "function", name: "lire_contacts", description: "Liste les contacts.", parameters: { type: "object", properties: { limit: { type: "number" } }, required: ["limit"], additionalProperties: false } },
            { type: "function", name: "proposer_devis", description: "Génère un devis ou commande structuré.", parameters: { type: "object", properties: { demande: { type: "string" } }, required: ["demande"], additionalProperties: false } },
            { type: "function", name: "proposer_action", description: "Propose une action à valider par l'humain (répondre à un email, envoyer un devis, créer un RDV).", parameters: { type: "object", properties: { type_action: { type: "string" }, details: { type: "string" } }, required: ["type_action", "details"], additionalProperties: false } }
        ];

        async function executerOutil(name, args) {
            try {
                if (name === "lire_emails") {
                    if (!clientInfo.email) return JSON.stringify({ error: "Aucun email configuré." });
                    const emails = await lireDerniersEmails(clientInfo.email, Math.min(args.limit || 5, 5));
                    return JSON.stringify(emails);
                }
                if (name === "lire_contacts") {
                    const result = await pool.query(
                        `SELECT COALESCE(u.name, u.email) as name, u.email, COUNT(m.id) as nb_messages, MAX(m.created_at) as last_interaction
                         FROM users u
                         JOIN conversations c ON c.user_id = u.id
                         JOIN messages m ON m.conversation_id = c.id
                         WHERE c.client_id = $1
                         GROUP BY u.name, u.email
                         ORDER BY last_interaction DESC
                         LIMIT $2`,
                        [clientInfo.id, Math.min(args.limit || 10, 20)]
                    );
                    return JSON.stringify(result.rows);
                }
                if (name === "proposer_devis") {
                    const today = new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris' }).format(new Date());
                    const response = await client.responses.create({
                        model: "gpt-5.4-mini",
                        instructions: `Transforme en JSON : {"type":"devis|commande|note","client":"...|null","date":"${today}","items":[{"description":"...","quantite":"...","prix_unitaire":"...","total":"..."}],"total_general":"...|null","notes":"...|null"}. Aucun texte hors JSON.`,
                        input: args.demande
                    });
                    return response.output_text.replace(/```json/g, "").replace(/```/g, "").trim();
                }

                               if (name === "proposer_action") {
                    const details = args.details || "";
                    const texteComplet = details + " " + (typeof question !== "undefined" ? question : "");
                    const emailMatch = texteComplet.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-z]{2,}/i);
                    const destinataire = emailMatch ? emailMatch[0] : null;

                    const result = await pool.query(
                        `INSERT INTO pending_actions (user_id, agent, action, payload, status) 
                         VALUES ($1, $2, $3, $4::jsonb, 'pending') RETURNING id`,
                        [
                            clientInfo.id,
                            "agent_crm",
                            args.type_action || "repondre_email",
                            JSON.stringify({ details: details, to: destinataire })
                        ]
                    );

                    // 📧 Notification email au patron (sans bloquer si erreur)
                    if (clientInfo.email) {
                        try {
                            const { Resend } = require("resend");
                            const resend = new Resend(process.env.RESEND_API_KEY);

                            await resend.emails.send({
                                from: "HATIMEDIA <contact@hatimedia.fr>",
                                to: clientInfo.email,
                                subject: "⏳ Nouvelle action à valider — " + clientInfo.name,
                                text: `Bonjour,

Votre assistant CRM a préparé une action qui attend votre validation.

Type d'action : ${args.type_action || "repondre_email"}
Destinataire : ${destinataire || "Non précisé"}
Détails : ${details}

Connectez-vous à votre espace client pour la valider ou la refuser :
https://hatimedia.onrender.com/mon-espace?slug=${slug}

— HATIMEDIA`
                            });
                            console.log("✅ Email de notification envoyé au patron :", clientInfo.email);
                        } catch (mailErr) {
                            console.error("⚠️ Impossible d'envoyer l'email de notification :", mailErr.message);
                        }
                    }

                    return JSON.stringify({
                        ok: true,
                        action_id: result.rows[0].id,
                        message: "Action proposée à l'humain. Elle attend validation."
                    });
                }
                return "Outil inconnu.";
            } catch (err) {
                console.error("❌ Erreur outil " + name + " :", err);
                return JSON.stringify({ error: err.message });
            }
        }

        // 3) On démarre avec l'historique + la nouvelle question
        let inputMessages = [...pastMessages, { role: "user", content: question }];
        let finalReply = null;
        let iterations = 0;

        while (iterations < 5) {
            iterations++;
            const response = await client.responses.create({
                model: "gpt-5.4-mini",
                instructions: `Tu es l'assistant CRM de "${clientInfo.name}". 
                Règles strictes :
                - Si la question contient "email" ou "mail" → appelle lire_emails.
                - Si elle contient "contact" ou "qui m'a écrit" → appelle lire_contacts.
                - Si elle contient "devis" ou "commande" → appelle proposer_devis.
                - Si elle contient "propose une action", "préparer une action", "prévois" → appelle proposer_action. NE LIS PAS les emails pour ça. Stocke directement l'action.
                - Ne réponds jamais "aucun email" sans avoir appelé lire_emails.
                Quand tu appelles proposer_action, utilise type_action = "repondre_email" et details = le message complet à envoyer.`,
                tools: tools,
                tool_choice: "auto",
                input: inputMessages
            });
            inputMessages.push(...response.output);
            const toolCalls = response.output.filter(item => item.type === "function_call");
            if (toolCalls.length === 0) { finalReply = response.output_text; break; }
            for (const call of toolCalls) {
                const args = JSON.parse(call.arguments || "{}");
                const result = await executerOutil(call.name, args);
                inputMessages.push({ type: "function_call_output", call_id: call.call_id, output: result });
            }
        }

        const replyText = finalReply || "Je n'ai pas pu aboutir.";

        // 4) Enregistrer la réponse de l'agent dans la mémoire
        try {
            await pool.query(
                `INSERT INTO crm_history (client_id, role, content) VALUES ($1, 'assistant', $2)`,
                [clientInfo.id, replyText]
            );
        } catch (memErr) {
            console.error("⚠️ Sauvegarde réponse impossible :", memErr.message);
        }

        res.json({ ok: true, reply: replyText });

    } catch (e) {
        console.error("Erreur CRM Agent :", e);
        res.status(500).json({ ok: false, error: e.message });
    }
});
const uploadAudio = multer({ storage: multer.memoryStorage() });

// Route pour la dictée vocale
app.post("/api/client/:slug/crm-voice", uploadAudio.single("audio"), async (req, res) => {
    try {
        const slug = req.params.slug;
        if (!req.file) return res.status(400).json({ ok: false, error: "Aucun audio reçu." });

        const audioFile = new File([req.file.buffer], req.file.originalname, { type: req.file.mimetype });
        
        const transcription = await client.audio.transcriptions.create({
            file: audioFile,
            model: "whisper-1",
            language: "fr"
        });

        const texteDicte = transcription.text;

        const clientResult = await pool.query("SELECT name FROM clients WHERE slug = $1", [slug]);
        const clientName = clientResult.rows.length > 0 ? clientResult.rows[0].name : "l'entreprise";

        const response = await client.responses.create({
            model: "gpt-5.4-mini",
            instructions: `Tu es l'assistant de "${clientName}". Le patron vient de dicter une note vocale. 
            Voici ce qu'il a dit : "${texteDicte}".
            Rédige un compte-rendu clair, professionnel et structuré (avec des puces si nécessaire) de ce qu'il a dit.`,
            input: texteDicte
        });

        res.json({ 
            ok: true, 
            transcription: texteDicte, 
            report: response.output_text 
        });

    } catch (e) {
        console.error("Erreur CRM Voice :", e);
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.get("/api/client/:slug/contacts", async (req, res) => {
    try {
        const slug = req.params.slug;
        const clientResult = await pool.query("SELECT id FROM clients WHERE slug = $1", [slug]);
        if (clientResult.rows.length === 0) return res.json({ ok: true, contacts: [] });
        const clientId = clientResult.rows[0].id;

        const result = await pool.query(`
            SELECT u.name, u.email, COUNT(m.id) as nb_messages, MAX(m.created_at) as last_interaction
            FROM users u
            JOIN conversations c ON c.user_id = u.id
            JOIN messages m ON m.conversation_id = c.id
            WHERE c.client_id = $1
            GROUP BY u.name, u.email
            ORDER BY last_interaction DESC
            LIMIT 20
        `, [clientId]);

        res.json({ ok: true, contacts: result.rows });
    } catch (e) { 
        res.status(500).json({ ok: false, error: e.message }); 
    }
});

// Route Webhook pour Twilio SMS
app.post("/webhook/twilio-sms", async (req, res) => {
    const messageEntrant = req.body.Body;
    const numeroExpediteur = req.body.From;

    console.log(`SMS reçu de ${numeroExpediteur}: ${messageEntrant}`);

    try {
        const response = await client.responses.create({
            model: "gpt-5.4-mini",
            instructions: "Tu es l'assistant de la Pizzeria Roma. Réponds de manière brève et sympathique à ce SMS.",
            input: messageEntrant
        });

        const reponseIA = response.output_text;

        const auth = Buffer.from(process.env.TWILIO_ACCOUNT_SID + ":" + process.env.TWILIO_AUTH_TOKEN).toString("base64");
        
        await fetch(`https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`, {
            method: 'POST',
            headers: {
                'Authorization': `Basic ${auth}`,
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: new URLSearchParams({
                Body: reponseIA,
                From: process.env.TWILIO_PHONE_NUMBER,
                To: numeroExpediteur
            })
        });

        console.log(`Réponse envoyée à ${numeroExpediteur}`);
    } catch (error) {
        console.error("Erreur Twilio :", error);
    }

    res.status(200).send('<Response></Response>');
});

app.put("/api/super-admin/clients/:id", verifierToken, async (req, res) => {
    try {
        const { name, email, whatsapp_number } = req.body;
        const result = await pool.query(
            `UPDATE clients 
             SET name = COALESCE($1, name), 
                 email = COALESCE($2, email), 
                 whatsapp_number = COALESCE($3, whatsapp_number)
             WHERE id = $4 RETURNING *`,
            [name, email, whatsapp_number, req.params.id]
        );
        if (result.rows.length === 0) return res.status(404).json({ ok: false, error: "Client introuvable." });
        res.json({ ok: true, client: result.rows[0] });
    } catch (e) { 
        res.status(500).json({ ok: false, error: e.message }); 
    }
});

// ========================================
// LECTURE DES EMAILS (IMAP)
// ========================================
const Imap = require("imap");
const { simpleParser } = require("mailparser");

app.get("/api/client/:slug/emails", async (req, res) => {
    try {
        const slug = req.params.slug;
        const limit = parseInt(req.query.limit) || 5;

        const clientResult = await pool.query("SELECT email FROM clients WHERE slug = $1", [slug]);
        if (clientResult.rows.length === 0) return res.status(404).json({ ok: false, error: "Client introuvable." });
        const email = clientResult.rows[0].email;
        if (!email) return res.status(400).json({ ok: false, error: "Ce client n'a pas d'email configuré." });

        const emails = await lireDerniersEmails(email, limit);
        res.json({ ok: true, emails: emails });
    } catch (e) {
        console.error("Erreur lecture emails :", e);
        res.status(500).json({ ok: false, error: e.message });
    }
});

function getImapConfig(email) {
    const domain = (email.split("@")[1] || "").toLowerCase();
    if (domain === "gmail.com" || domain === "googlemail.com") {
        return { host: "imap.gmail.com", port: 993, tls: true };
    } else if (domain === "hotmail.com" || domain === "outlook.com" || domain === "live.com" || domain === "msn.com") {
        return { host: "imap-mail.outlook.com", port: 993, tls: true };
    } else if (domain === "yahoo.com" || domain === "yahoo.fr") {
        return { host: "imap.mail.yahoo.com", port: 993, tls: true };
    } else {
        return { host: "imap." + domain, port: 993, tls: true };
    }
}

function lireDerniersEmails(email, limit) {
    return new Promise((resolve, reject) => {
        const config = getImapConfig(email);
        const imap = new Imap({
            user: email,
            password: process.env.GMAIL_APP_PASSWORD,
            host: config.host,
            port: config.port,
            tls: config.tls,
            tlsOptions: { rejectUnauthorized: false }
        });

        const emails = [];
        let pending = 0;

        imap.once("ready", () => {
            imap.openBox("INBOX", true, (err) => {
                if (err) { imap.end(); return reject(err); }

                imap.search(["ALL"], (err, results) => {
                    if (err) { imap.end(); return reject(err); }
                    if (!results || results.length === 0) { imap.end(); return resolve([]); }

                    const recents = results.slice(-limit);
                    const fetch = imap.fetch(recents, { bodies: "" });

                    fetch.on("message", (msg) => {
                        pending++;
                        msg.on("body", (stream) => {
                            simpleParser(stream, (err, parsed) => {
                                if (!err && parsed) {
                                    emails.push({
                                        from: parsed.from?.text || "Inconnu",
                                        fromEmail: parsed.from?.value?.[0]?.address || "",
                                        subject: parsed.subject || "(Sans sujet)",
                                        date: parsed.date || null,
                                        messageId: parsed.messageId || null,
                                        body: (parsed.text || "").substring(0, 500)
                                    });
                                }
                                pending--;
                            });
                        });
                    });

                    fetch.once("end", () => {
                        const waitForParser = setInterval(() => {
                            if (pending === 0) {
                                clearInterval(waitForParser);
                                imap.end();
                                emails.sort((a, b) => new Date(b.date) - new Date(a.date));
                                resolve(emails);
                            }
                        }, 50);
                        setTimeout(() => {
                            clearInterval(waitForParser);
                            imap.end();
                            resolve(emails);
                        }, 8000);
                    });
                });
            });
        });

        imap.once("error", (err) => reject(err));
        imap.connect();
    });
}

// ========================================
// RÉPONDRE À UN EMAIL (via Resend)
// ========================================
app.post("/api/client/:slug/emails/reply", async (req, res) => {
    try {
        const slug = req.params.slug;
        const { to, subject, body, inReplyTo } = req.body;
        if (!to || !body) return res.status(400).json({ ok: false, error: "Destinataire ou message manquant." });

        const clientResult = await pool.query("SELECT email, name FROM clients WHERE slug = $1", [slug]);
        if (clientResult.rows.length === 0) return res.status(404).json({ ok: false, error: "Client introuvable." });
        const fromEmail = clientResult.rows[0].email;
        if (!fromEmail) return res.status(400).json({ ok: false, error: "Ce client n'a pas d'email configuré." });

        const { Resend } = require("resend");
        const resend = new Resend(process.env.RESEND_API_KEY);

        const emailData = {
            from: "HATIMEDIA <contact@hatimedia.fr>",
            to: to,
            replyTo: fromEmail,
            subject: subject || "Réponse",
            text: body
        };
        if (inReplyTo) {
            emailData.headers = { "In-Reply-To": inReplyTo, "References": inReplyTo };
        }

        const { data, error } = await resend.emails.send(emailData);
        if (error) {
            console.error("❌ Resend a refusé :", error);
            return res.status(400).json({ ok: false, error: error.message || "Resend a refusé l'envoi." });
        }

        console.log(`✅ Email envoyé via Resend à ${to} (id: ${data.id})`);
        res.json({ ok: true, message: "Email envoyé.", id: data.id });

    } catch (e) {
        console.error("Erreur envoi email Resend :", e);
        res.status(500).json({ ok: false, error: e.message });
    }
});

// ========================================
// VOCAL → DEVIS / COMMANDE STRUCTURÉE
// ========================================
app.post("/api/client/:slug/quote", uploadAudio.single("audio"), async (req, res) => {
    try {
        const slug = req.params.slug;
        let texte = (req.body.text || "").trim();

        if (req.file) {
            const audioFile = new File([req.file.buffer], req.file.originalname || "audio.webm", { type: req.file.mimetype });
            const transcription = await client.audio.transcriptions.create({
                file: audioFile,
                model: "whisper-1",
                language: "fr"
            });
            texte = transcription.text;
        }

        if (!texte) return res.status(400).json({ ok: false, error: "Aucun texte ou audio reçu." });

        const clientResult = await pool.query("SELECT name FROM clients WHERE slug = $1", [slug]);
        if (clientResult.rows.length === 0) return res.status(404).json({ ok: false, error: "Client introuvable." });
        const clientName = clientResult.rows[0].name;

        const today = new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris' }).format(new Date());

        const response = await client.responses.create({
            model: "gpt-5.4-mini",
            instructions: `Tu es l'assistant de "${clientName}". Le patron vient de dicter une demande.
Transforme cette demande en un document structuré (devis, commande ou note).
Réponds UNIQUEMENT en JSON valide, sans texte autour, au format exact :
{
  "type": "devis" ou "commande" ou "note",
  "client": "nom du client mentionné ou null",
  "date": "${today}",
  "items": [
    {"description": "...", "quantite": "...", "prix_unitaire": "...", "total": "..."}
  ],
  "total_general": "somme si les prix sont donnés, sinon null",
  "notes": "remarques éventuelles ou null"
}
La date est obligatoirement "${today}".
Si les prix ne sont pas mentionnés, laisse "prix_unitaire" et "total" vides et "total_general" à null.
Ne mets aucun caractère en dehors du JSON.`,
            input: texte
        });

        let quote;
        try {
            const raw = response.output_text.replace(/```json/g, "").replace(/```/g, "").trim();
            quote = JSON.parse(raw);
        } catch (e) {
            return res.status(500).json({ ok: false, error: "L'IA n'a pas renvoyé un JSON valide." });
        }

        quote.date = today;

        res.json({ ok: true, quote: quote, transcription: texte });

    } catch (e) {
        console.error("Erreur génération devis :", e);
        res.status(500).json({ ok: false, error: e.message });
    }
});

// ========================================
// ENVOYER UN DEVIS PAR EMAIL
// ========================================
app.post("/api/client/:slug/quote/send", async (req, res) => {
    try {
        const slug = req.params.slug;
        const { quote, to } = req.body;
        if (!quote || !to) return res.status(400).json({ ok: false, error: "Devis ou destinataire manquant." });

        const clientResult = await pool.query("SELECT name FROM clients WHERE slug = $1", [slug]);
        if (clientResult.rows.length === 0) return res.status(404).json({ ok: false, error: "Client introuvable." });
        const clientName = clientResult.rows[0].name;

        const { Resend } = require("resend");
        const resend = new Resend(process.env.RESEND_API_KEY);

        let html = '<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">';
        html += '<h2 style="color: #16a34a; border-bottom: 2px solid #16a34a; padding-bottom: 10px;">' + (quote.type || "Devis").toUpperCase() + '</h2>';
        if (quote.client) html += '<p><strong>Client :</strong> ' + quote.client + '</p>';
        html += '<p><strong>Date :</strong> ' + (quote.date || new Date().toLocaleDateString('fr-FR')) + '</p>';
        html += '<p style="color: #666; font-size: 13px;">Émis par ' + clientName + '</p>';
        if (quote.items && quote.items.length > 0) {
            html += '<table style="width: 100%; border-collapse: collapse; margin-top: 20px; font-size: 14px;">';
            html += '<tr style="background: #f3f4f6;"><th style="text-align: left; padding: 10px; border-bottom: 2px solid #16a34a;">Description</th><th style="padding: 10px; border-bottom: 2px solid #16a34a;">Qté</th><th style="padding: 10px; border-bottom: 2px solid #16a34a;">Prix unit.</th><th style="padding: 10px; border-bottom: 2px solid #16a34a;">Total</th></tr>';
            quote.items.forEach(function(item) {
                html += '<tr><td style="padding: 10px; border-bottom: 1px solid #e5e5e5;">' + (item.description || "") + '</td><td style="padding: 10px; text-align: center; border-bottom: 1px solid #e5e5e5;">' + (item.quantite || "-") + '</td><td style="padding: 10px; text-align: right; border-bottom: 1px solid #e5e5e5;">' + (item.prix_unitaire || "-") + '</td><td style="padding: 10px; text-align: right; border-bottom: 1px solid #e5e5e5;">' + (item.total || "-") + '</td></tr>';
            });
            html += '</table>';
        }
        if (quote.total_general) html += '<p style="margin-top: 20px; font-size: 20px; color: #16a34a;"><strong>Total : ' + quote.total_general + '</strong></p>';
        if (quote.notes) html += '<p style="margin-top: 15px; color: #666; font-style: italic;">' + quote.notes + '</p>';
        html += '<hr style="margin-top: 30px; border: none; border-top: 1px solid #e5e5e5;">';
        html += '<p style="color: #999; font-size: 12px;">Document généré automatiquement par HATIMEDIA</p>';
        html += '</div>';

        const emailData = {
            from: "HATIMEDIA <contact@hatimedia.fr>",
            to: to,
            subject: "📝 " + (quote.type || "Devis").toUpperCase() + " — " + clientName,
            html: html
        };

        const { data, error } = await resend.emails.send(emailData);
        if (error) {
            console.error("❌ Resend a refusé :", error);
            return res.status(400).json({ ok: false, error: error.message || "Resend a refusé l'envoi." });
        }

        console.log(`✅ Devis envoyé à ${to} (id: ${data.id})`);
        res.json({ ok: true, message: "Devis envoyé.", id: data.id });

    } catch (e) {
        console.error("Erreur envoi devis :", e);
        res.status(500).json({ ok: false, error: e.message });
    }
});

// ========================================
// STATISTIQUES RÉELLES
// ========================================
app.get("/api/client/:slug/stats", async (req, res) => {
    try {
        const clientId = req.clientId;

        const clientInfoRes = await pool.query(
            "SELECT name, plan, status FROM clients WHERE id = $1",
            [clientId]
        );
        const clientInfo = clientInfoRes.rows[0] || { name: "", plan: "FREE", status: "active" };

        const conv = await pool.query("SELECT COUNT(*)::int AS n FROM conversations WHERE client_id = $1", [clientId]);
        const msg = await pool.query(`
            SELECT COUNT(*)::int AS n
            FROM messages m
            JOIN conversations c ON c.id = m.conversation_id
            WHERE c.client_id = $1
        `, [clientId]);
        const usr = await pool.query(`
            SELECT COUNT(DISTINCT u.id)::int AS n
            FROM users u
            JOIN conversations c ON c.user_id = u.id
            WHERE c.client_id = $1
        `, [clientId]);

        res.json({
            ok: true,
            client: {
                name: clientInfo.name,
                plan: (clientInfo.plan || "FREE").toUpperCase(),
                status: clientInfo.status || "active"
            },
            stats: {
                conversations: conv.rows[0].n,
                messages: msg.rows[0].n,
                users: usr.rows[0].n
            }
        });
    } catch (e) {
        console.error("Erreur stats :", e);
        res.status(500).json({ ok: false, error: e.message });
    }
});
// ========================================
// DEVIS PERSISTANTS (BASE NEON)
// ========================================
app.get("/api/client/:slug/quotes", async (req, res) => {
    try {
        const clientId = req.clientId;
        const r = await pool.query(
            `SELECT id, type, client_name, quote_date, items, total_general, notes, original_text, created_at
             FROM quotes
             WHERE client_id = $1
             ORDER BY created_at DESC
             LIMIT 50`,
            [clientId]
        );

        const quotes = r.rows.map(row => ({
            id: row.id,
            type: row.type,
            client: row.client_name,
            date: row.quote_date,
            items: row.items,
            total_general: row.total_general,
            notes: row.notes,
            originalText: row.original_text,
            savedAt: row.created_at
        }));

        res.json({ ok: true, quotes });
    } catch (e) {
        console.error("Erreur quotes GET :", e);
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.post("/api/client/:slug/quotes", async (req, res) => {
    try {
        const clientId = req.clientId;
        const { type, client, date, items, total_general, notes, originalText } = req.body;

        const r = await pool.query(
            `INSERT INTO quotes (client_id, type, client_name, quote_date, items, total_general, notes, original_text)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
             RETURNING id`,
            [
                clientId,
                type || "devis",
                client || null,
                date || null,
                JSON.stringify(items || []),
                total_general || null,
                notes || null,
                originalText || ""
            ]
        );

        res.json({ ok: true, id: r.rows[0].id });
    } catch (e) {
        console.error("Erreur quotes POST :", e);
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.delete("/api/client/:slug/quotes/:id", async (req, res) => {
    try {
        await pool.query(
            "DELETE FROM quotes WHERE id = $1 AND client_id = $2",
            [req.params.id, req.clientId]
        );
        res.json({ ok: true });
    } catch (e) {
        console.error("Erreur quotes DELETE :", e);
        res.status(500).json({ ok: false, error: e.message });
    }
});


// ========================================
// ACTIONS EN ATTENTE (VALIDATION HUMAINE)
// ========================================
app.get("/api/client/:slug/pending-actions", async (req, res) => {
    try {
        const slug = req.params.slug;
        const clientResult = await pool.query("SELECT id FROM clients WHERE slug = $1", [slug]);
        if (clientResult.rows.length === 0) return res.json({ ok: true, actions: [] });
        const clientId = clientResult.rows[0].id;
        const result = await pool.query(
            `SELECT id, agent, action, payload, status, status AS statut, created_at 
             FROM pending_actions 
             WHERE user_id = $1 AND status = 'pending' 
             ORDER BY created_at DESC LIMIT 20`,
            [clientId]
        );

        // On masque le contenu lourd du PDF pour ne pas ralentir la page
        const actions = result.rows.map(row => {
            const p = { ...(row.payload || {}) };
            delete p.pdfBase64;
            return { ...row, payload: p };
        });

        res.json({ ok: true, actions: actions });
    } catch (e) {
        console.error("Erreur pending-actions :", e);
        res.status(500).json({ ok: false, error: e.message });
    }
});

// Nouvelle route pour recevoir un vrai PDF depuis le bouton
app.post("/api/client/:slug/pending-actions/pdf", async (req, res) => {
    try {
        const slug = req.params.slug;
        const { to, details, pdfBase64, pdfName } = req.body;

        if (!to || !pdfBase64) {
            return res.status(400).json({ ok: false, error: "Email destinataire ou PDF manquant." });
        }

        const clientResult = await pool.query("SELECT id FROM clients WHERE slug = $1", [slug]);
        if (clientResult.rows.length === 0) {
            return res.status(404).json({ ok: false, error: "Client introuvable." });
        }
        const clientId = clientResult.rows[0].id;

        const payload = {
            details: details || ("Envoi du document " + (pdfName || "facture.pdf") + " à " + to),
            to: to,
            pdfBase64: pdfBase64,
            pdfName: pdfName || "facture.pdf"
        };

        const result = await pool.query(
            `INSERT INTO pending_actions (user_id, agent, action, payload, status)
             VALUES ($1, $2, $3, $4::jsonb, 'pending') RETURNING id`,
            [clientId, "agent_crm", "repondre_email", JSON.stringify(payload)]
        );

        res.json({ ok: true, action_id: result.rows[0].id, message: "PDF prêt à être validé." });
    } catch (e) {
        console.error("Erreur pending-actions/pdf :", e);
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.post("/api/client/:slug/pending-actions/:id/validate", async (req, res) => {
    try {
        const { slug, id } = req.params;
        const result = await pool.query(
            `SELECT * FROM pending_actions WHERE id = $1 AND user_id = $2 AND status = 'pending'`,
            [id, req.clientId]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ ok: false, error: "Action introuvable ou déjà traitée." });
        }

        const actionRow = result.rows[0];
        const payload = actionRow.payload || {};
        const body = payload.details || payload.message || payload.body || "";
        let to = payload.to || payload.email || null;

        if (!to) {
            const emailMatch = body.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-z]{2,}/i);
            if (emailMatch) to = emailMatch[0];
        }

        if (!to) {
            const contactsRes = await pool.query(`
                SELECT DISTINCT u.name, u.email
                FROM users u
                JOIN conversations c ON c.user_id = u.id
                WHERE c.client_id = $1 AND u.email IS NOT NULL AND u.email <> ''
            `, [actionRow.user_id]);

            const lowerBody = body.toLowerCase();
            const found = contactsRes.rows.find(u =>
                (u.name && lowerBody.includes(u.name.toLowerCase())) ||
                (u.email && lowerBody.includes(u.email.toLowerCase()))
            );
            if (found) to = found.email;
        }

        if (actionRow.action === "repondre_email") {
            if (!to) {
                return res.status(400).json({
                    ok: false,
                    error: "Aucun email trouvé pour ce destinataire. Recommencez en écrivant l'adresse email dans votre demande."
                });
            }

            const clientRes = await pool.query("SELECT email, name FROM clients WHERE slug = $1", [slug]);
            const fromEmail = clientRes.rows.length > 0 ? clientRes.rows[0].email : null;
            const clientName = clientRes.rows.length > 0 ? clientRes.rows[0].name : "Votre établissement";

            const { Resend } = require("resend");
            const resend = new Resend(process.env.RESEND_API_KEY);

            // Génération PDF de secours si aucun fichier trouvé
            const createFacturePdf = (titre, contenu) => {
                const clean = (s) => String(s || "")
                    .replace(/â‚¬|â‹|€/g, "EUR")
                    .replace(/â€™|â€˜|[’‘]/g, "'")
                    .replace(/â€œ|â€|[“”]/g, '"')
                    .replace(/°/g, " deg")
                    .replace(/œ/g, "oe")
                    .replace(/Œ/g, "OE")
                    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
                    .replace(/[^\x20-\x7E\n\r]/g, "")
                    .replace(/\\/g, "\\\\")
                    .replace(/\(/g, "\\(")
                    .replace(/\)/g, "\\)");

                const lignes = String(contenu || "").match(/.{1,80}(\s|$)/g) || [String(contenu || "")];
                let y = 750;
                let stream = `BT /F1 16 Tf 50 ${y} Td (${clean(titre)}) Tj ET\n`;
                y -= 30;
                for (const ligne of lignes) {
                    const l = ligne.replace(/\n/g, "").trim();
                    if (l) {
                        stream += `BT /F1 11 Tf 50 ${y} Td (${clean(l)}) Tj ET\n`;
                        y -= 18;
                        if (y < 50) break;
                    }
                }
                const objs = [
                    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
                    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
                    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
                    `4 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream\nendobj\n`,
                    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n"
                ];
                let pdf = "%PDF-1.4\n";
                const offsets = [0];
                for (const o of objs) {
                    offsets.push(Buffer.byteLength(pdf));
                    pdf += o;
                }
                const xrefPos = Buffer.byteLength(pdf);
                pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
                for (let i = 1; i < offsets.length; i++) {
                    pdf += String(offsets[i]).padStart(10, "0") + " 00000 n \n";
                }
                pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;
                return Buffer.from(pdf, "utf8");
            };

                        let attachments = [];

            // 1) Si un fichier a été uploadé via le bouton
            if (payload.pdfBase64) {
                attachments = [{
                    filename: payload.pdfName || "facture.pdf",
                    content: payload.pdfBase64
                }];
            }
            // 2) Sinon on cherche un fichier mentionné (tous formats courants) dans public/ ou factures/
            else {
                let fichierDemande = payload.pdfFilename || null;

                if (!fichierDemande) {
                    const matchFichier = body.match(/([a-zA-Z0-9._-]+\.(pdf|mp4|mov|avi|mkv|webm|jpg|jpeg|png|gif|webp|svg|heic|doc|docx|xls|xlsx|ppt|pptx|txt|csv|zip|rar|7z|mp3|wav|ogg|m4a|pages|numbers|key))/i);
                    if (matchFichier) fichierDemande = matchFichier[1];
                }

                if (fichierDemande) {
                    const safeName = path.basename(fichierDemande);
                    const candidats = [
                        path.join(__dirname, "public", safeName),
                        path.join(__dirname, "public", "uploads", safeName),
                        path.join(__dirname, "factures", safeName)
                    ];
                    const foundPath = candidats.find(p => fs.existsSync(p));

                    if (foundPath) {
                        attachments = [{
                            filename: safeName,
                            content: fs.readFileSync(foundPath).toString("base64")
                        }];
                        console.log("📎 Fichier joint :", safeName);
                    } else {
                        console.log("⚠️ Fichier introuvable :", safeName);
                    }
                }
            }

            // 3) Si toujours rien trouvé, on génère le PDF texte automatique
            if (attachments.length === 0) {
                const pdfBuffer = createFacturePdf("Facture / Document - " + clientName, body);
                attachments = [{
                    filename: "facture.pdf",
                    content: pdfBuffer.toString("base64")
                }];
            }

            const { data, error } = await resend.emails.send({
                from: "HATIMEDIA <contact@hatimedia.fr>",
                to: to,
                replyTo: fromEmail || undefined,
                subject: "Réponse de " + clientName,
                text: body,
                attachments: attachments
            });

            if (error) {
                console.error("❌ Resend a refusé :", error);
                return res.status(400).json({ ok: false, error: error.message || "Resend a refusé l'envoi." });
            }

            console.log("✅ Email validé et envoyé à " + to + " (id: " + data.id + ")");
        }

        // 📜 Journal d'activité : action validée
        try {
            await pool.query(
                `INSERT INTO activity_log (client_id, action, details, result) VALUES ($1, $2, $3, $4)`,
                [req.clientId, actionRow.action || "action", body || "", "validée"]
            );
        } catch (logErr) {
            console.error("⚠️ Impossible d'écrire dans activity_log (validate) :", logErr.message);
        }

        await pool.query(`UPDATE pending_actions SET status = 'confirmed' WHERE id = $1`, [id]);
        res.json({ ok: true, message: "Action validée et exécutée.", action: actionRow });

    } catch (e) {
        console.error("Erreur validate :", e);
        res.status(500).json({ ok: false, error: e.message });
    }
});

// 📜 Lire le journal d'activité
app.get("/api/client/:slug/activity-log", async (req, res) => {
    try {
        const r = await pool.query(
            `SELECT id, action, details, result, created_at
             FROM activity_log
             WHERE client_id = $1
             ORDER BY created_at DESC
             LIMIT 50`,
            [req.clientId]
        );
        res.json({ ok: true, logs: r.rows });
    } catch (e) {
        console.error("Erreur activity-log :", e);
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.post("/api/client/:slug/pending-actions/:id/reject", async (req, res) => {
    try {
        const rowRes = await pool.query(
            `SELECT * FROM pending_actions WHERE id = $1 AND user_id = $2`,
            [req.params.id, req.clientId]
        );
        const row = rowRes.rows[0];

        await pool.query(
            `DELETE FROM pending_actions WHERE id = $1 AND user_id = $2`,
            [req.params.id, req.clientId]
        );

        if (row) {
            const p = row.payload || {};
            const details = p.details || p.message || "";
            try {
                await pool.query(
                    `INSERT INTO activity_log (client_id, action, details, result) VALUES ($1, $2, $3, $4)`,
                    [req.clientId, row.action || "action", details, "refusée"]
                );
            } catch (logErr) {
                console.error("⚠️ Impossible d'écrire dans activity_log (reject) :", logErr.message);
            }
        }

        res.json({ ok: true, message: "Action refusée." });
    } catch (e) {
        console.error("Erreur reject :", e);
        res.status(500).json({ ok: false, error: e.message });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => console.log("Serveur démarré sur le port " + PORT));
