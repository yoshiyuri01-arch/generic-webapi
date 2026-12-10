const express = require('express');
const fs = require('fs');
const path = require('path');
// API Key などの環境変数は .env.local から読み込む
require('dotenv').config({ path: path.join(__dirname, '.env.local') });

const app = express();
const PORT = process.env.PORT || 8080;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ===== 設定 =====
// LLM_PROVIDER が未指定なら、有効なキーが片方だけ設定されている場合にそのプロバイダを使う。
// 両方設定されている場合は OpenAI を使う。
function isConfiguredApiKey(value) {
    const key = typeof value === 'string' ? value.trim() : '';
    return Boolean(key) && !/^(your[_-]|sk-x+$|x+$|placeholder)/i.test(key);
}

const requestedProvider = (process.env.LLM_PROVIDER || '').trim().toLowerCase();
const hasOpenAIKey = isConfiguredApiKey(process.env.OPENAI_API_KEY);
const hasGeminiKey = isConfiguredApiKey(process.env.GEMINI_API_KEY);
const PROVIDER = requestedProvider || (hasGeminiKey && !hasOpenAIKey ? 'gemini' : 'openai');

// プロバイダごとに利用するモデル
const MODELS = {
    openai: 'gpt-6-luna',        // OpenAI（デフォルト）
    gemini: 'gemini-4-hydrogen', // Google Gemini
};
const MODEL = MODELS[PROVIDER];

let promptTemplate;
try {
    promptTemplate = fs.readFileSync(path.join(__dirname, 'prompt.md'), 'utf8');
} catch (error) {
    console.error('Error reading prompt.md:', error);
    process.exit(1);
}

const OPENAI_API_ENDPOINT = 'https://api.openai.com/v1/chat/completions';
const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models/';

// public/ 内の .html 一覧を返す（index.html がこの一覧を使ってリンクを表示する）
app.get('/api/pages', (req, res) => {
    const files = fs.readdirSync(path.join(__dirname, 'public'))
        .filter(name => name.endsWith('.html') && name !== 'index.html');
    res.json(files);
});

// 問題数の上限（過剰なリクエストでトークンを浪費しないようにする）
const MAX_COUNT = 20;

app.post('/api/', async (req, res) => {
    try {
        // title と、変数置換に使うその他のキーを受け取る
        // （prompt.md がプロンプトを定義するので、リクエストでの上書きは許可しない）
        const { title = 'Generated Content', ...variables } = req.body;

        // count が指定されている場合は 1〜MAX_COUNT の範囲に収める
        if (variables.count !== undefined) {
            const count = Number(variables.count);
            if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) {
                return res.status(400).json({
                    error: `count must be an integer between 1 and ${MAX_COUNT}`,
                });
            }
        }

        // prompt.md のテンプレート変数 ${key} をリクエストの値で置換する
        const finalPrompt = fillTemplate(promptTemplate, variables);

        let result;
        if (PROVIDER === 'openai') {
            result = await callOpenAI(finalPrompt);
        } else if (PROVIDER === 'gemini') {
            result = await callGemini(finalPrompt);
        } else {
            return res.status(400).json({ error: 'LLM_PROVIDER は openai または gemini に設定してください。' });
        }

        res.json({
            title: title,
            data: result,
        });

    } catch (error) {
        // APIキーやプロバイダの応答内容は返さず、次に確認する項目を案内する
        console.error('API Error:', error.message);
        res.status(error.statusCode || 500).json({
            error: error.publicMessage || 'クイズを生成できませんでした。サーバーログを確認してください。',
        });
    }
});

// prompt.md 内の ${key} を variables の値で安全に置換する
function fillTemplate(template, variables) {
    return template.replace(/\$\{(\w+)\}/g, (match, key) => {
        return Object.prototype.hasOwnProperty.call(variables, key)
            ? String(variables[key])
            : match; // 対応する値がなければそのまま残す
    });
}

async function callOpenAI(prompt) {
    const apiKey = requireApiKey('OPENAI_API_KEY');

    const response = await fetch(OPENAI_API_ENDPOINT, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
            model: MODEL,
            messages: [
                { role: 'system', content: prompt }
            ],
            max_completion_tokens: 2000,
            response_format: { type: "json_object" }
        })
    });

    if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw createProviderError(response.status, error.error?.message);
    }

    const data = await response.json();
    const responseText = data.choices?.[0]?.message?.content;
    if (typeof responseText !== 'string' || !responseText.trim()) {
        throw createResponseError('OpenAI returned an empty response');
    }
    return extractArray(responseText);
}

async function callGemini(prompt) {
    const apiKey = requireApiKey('GEMINI_API_KEY');

    const response = await fetch(`${GEMINI_API_BASE_URL}${MODEL}:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            contents: [{
                parts: [{ text: prompt }]
            }],
            generationConfig: {
                // 思考型モデルでは思考トークンもこの上限に含まれるため、余裕を持たせる
                maxOutputTokens: 8192,
                response_mime_type: "application/json",
                // クイズ生成に深い思考は不要。HIGH（既定）だと思考で上限に達し JSON が途中で切れることがある
                thinkingConfig: { thinkingLevel: "LOW" }
            }
        })
    });

    if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw createProviderError(response.status, error.error?.message);
    }

    const data = await response.json();
    const responseText = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (typeof responseText !== 'string' || !responseText.trim()) {
        throw createResponseError('Gemini returned an empty response');
    }
    return extractArray(responseText);
}

function requireApiKey(name) {
    const value = process.env[name];
    if (!isConfiguredApiKey(value)) {
        const error = new Error(`${name} is missing or is still a placeholder`);
        error.statusCode = 503;
        error.publicMessage = `サーバーに ${name} が設定されていません。.env.local に実際のAPIキーを設定してサーバーを再起動してください。`;
        throw error;
    }
    return value.trim();
}

function createProviderError(status, detail) {
    const error = new Error(detail || `LLM provider returned HTTP ${status}`);
    error.statusCode = status >= 500 ? 502 : status;

    if (status === 401 || status === 403) {
        error.publicMessage = 'APIキーが無効か、選択したサービスで利用できません。.env.local のキーと LLM_PROVIDER の設定を確認してください。';
    } else if (status === 429) {
        error.publicMessage = 'APIの利用上限または利用枠に達しました。APIサービスの利用状況・支払い設定を確認してください。';
    } else if (status >= 500) {
        error.publicMessage = 'AIサービス側でエラーが発生しました。少し待ってからもう一度お試しください。';
    } else {
        error.publicMessage = `AIサービスへのリクエストが拒否されました (HTTP ${status})。サーバーログを確認してください。`;
    }
    return error;
}

function createResponseError(message) {
    const error = new Error(message);
    error.statusCode = 502;
    error.publicMessage = 'AIから有効なクイズデータが返されませんでした。もう一度お試しください。';
    return error;
}

// LLM が返した JSON 文字列をパースし、最初に見つかった配列を取り出す
function extractArray(responseText) {
    let parsedData;
    try {
        parsedData = JSON.parse(responseText);
    } catch (parseError) {
        throw createResponseError('Failed to parse LLM response: ' + parseError.message);
    }

    if (!parsedData || typeof parsedData !== 'object' || Array.isArray(parsedData)) {
        throw createResponseError('LLM response is not a JSON object');
    }

    const arrayData = Object.values(parsedData).find(Array.isArray);
    if (!arrayData) {
        throw createResponseError('No array found in the LLM response object.');
    }
    return arrayData;
}

app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT}`);
    console.log(`Config: ${PROVIDER} - ${MODEL}`);
});
