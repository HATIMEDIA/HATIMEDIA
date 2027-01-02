const { Pool } = require("pg");
const OpenAI = require("openai");

const NEON_URL = process.env.DATABASE_URL;
const pool = new Pool({
    connectionString: NEON_URL,
    ssl: { rejectUnauthorized: false }
});

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

async function rechercherDansBase(question, clientId, limite = 3) {
    try {
        if (!clientId) return [];

        const response = await client.embeddings.create({
            model: "text-embedding-3-small",
            input: question
        });
        const vecteur = response.data[0].embedding;

        const vecteurStr = "[" + vecteur.join(",") + "]";
        const result = await pool.query(
            `SELECT source, content, 1 - (embedding <=> $1::vector) AS similarite
             FROM knowledge_base
             WHERE client_id = $2
             ORDER BY embedding <=> $1::vector
             LIMIT $3`,
            [vecteurStr, clientId, limite]
        );

        const resultats = result.rows.filter(r => Number(r.similarite) > 0.15);

        console.log(`🔍 RAG : ${resultats.length} résultat(s) pertinent(s)`);
        resultats.forEach(r => console.log(`   → ${r.source} (similarité ${r.similarite.toFixed(3)})`));
        return resultats;
    } catch (error) {
        console.error("❌ Erreur RAG :", error.message);
        return [];
    }
}

async function getContexteRAG(question, clientId = null) {
    const resultats = await rechercherDansBase(question, clientId, 3);
    if (resultats.length === 0) return "";

    let contexte = "\n\n📚 Informations de la base de connaissances :\n";
    for (const r of resultats) {
        contexte += `\n[Source : ${r.source}]\n${r.content}\n`;
    }
    return contexte;
}

module.exports = { rechercherDansBase, getContexteRAG };
