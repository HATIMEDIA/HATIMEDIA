const { Pool } = require("pg");
const OpenAI = require("openai");
require("dotenv").config();

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

function chunkText(text, chunkSize = 500, overlap = 80) {
    const chunks = [];
    for (let i = 0; i < text.length; i += chunkSize - overlap) {
        chunks.push(text.slice(i, i + chunkSize));
    }
    return chunks;
}

async function ajouterDansKnowledge(clientId, source, texte) {
    const morceaux = chunkText(texte);
    for (const morceau of morceaux) {
        const emb = await openai.embeddings.create({
            model: "text-embedding-3-small",
            input: morceau
        });
        const vecteur = "[" + emb.data[0].embedding.join(",") + "]";

        await pool.query(
            `INSERT INTO knowledge_base (client_id, source, content, embedding)
             VALUES ($1, $2, $3, $4::vector)`,
            [clientId, source, morceau, vecteur]
        );
    }
    console.log(`✅ ${morceaux.length} morceau(x) ajouté(s) pour ${source}`);
}

const MENU_PIZZERIA_ROMA = `
Pizzeria Roma - Menu et Tarifs :
- Pizza Margherita : 9 €
- Pizza Regina : 11 €
- Pizza 4 Fromages : 12 €
- Lasagnes maison : 13 €
- Tiramisu : 6 €
Horaires : mardi au dimanche, 11h30-14h30 et 18h30-22h30. Fermé le lundi.
Adresse : 12 rue de la Paix, Paris.
Téléphone / WhatsApp : 06 12 34 56 78.
`;

(async () => {
    try {
        const c = await pool.query("SELECT id FROM clients WHERE slug = 'pizzeria-roma'");
        if (c.rows.length === 0) throw new Error("Client pizzeria-roma introuvable");
        const clientId = c.rows[0].id;

        await ajouterDansKnowledge(clientId, "menu-pizzeria-roma", MENU_PIZZERIA_ROMA);
        process.exit(0);
    } catch (e) {
        console.error("❌ Erreur ingestion :", e);
        process.exit(1);
    }
})();
// Exemple d'utilisation : ingérer le menu de la Pizzeria Roma
// ingestDocument(1, "Menu Pizzeria Roma", "Notre menu : Margherita 9€, Regina 11€, 4 Fromages 12€...");
