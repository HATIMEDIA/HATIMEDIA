// ingest.js
const { Pool } = require('pg');
const OpenAI = require('openai');
require('dotenv').config();

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// Fonction pour découper le texte en morceaux
function chunkText(text, chunkSize = 500, overlap = 80) {
    const chunks = [];
    for (let i = 0; i < text.length; i += chunkSize - overlap) {
        chunks.push(text.slice(i, i + chunkSize));
    }
    return chunks;
}

async function ingestDocument(clientId, title, content) {
    // 1) Créer le document parent
    const docRes = await pool.query(
        'INSERT INTO documents (client_id, title, source_type) VALUES ($1, $2, $3) RETURNING id',
        [clientId, title, 'text']
    );
    const documentId = docRes.rows[0].id;

    // 2) Découper le contenu
    const chunks = chunkText(content);

    // 3) Pour chaque morceau, créer l'embedding et l'enregistrer
    for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const embeddingRes = await openai.embeddings.create({
            model: "text-embedding-3-small",
            input: chunk,
            encoding_format: "float"
        });
        const embedding = embeddingRes.data[0].embedding; // C'est un tableau de 1536 nombres

        await pool.query(
            'INSERT INTO document_chunks (document_id, chunk_index, content, embedding) VALUES ($1, $2, $3, $4)',
            [documentId, i, chunk, JSON.stringify(embedding)]
        );
    }
    console.log(`✅ Document "${title}" ingéré (${chunks.length} chunks).`);
}

// Exemple d'utilisation : ingérer le menu de la Pizzeria Roma
// ingestDocument(1, "Menu Pizzeria Roma", "Notre menu : Margherita 9€, Regina 11€, 4 Fromages 12€...");
