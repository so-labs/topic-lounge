import { GoogleGenAI } from "@google/genai";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { requireSession } from "../lib/turnstile-session.js";

// ESモジュールの環境で__dirnameと__filenameを再現
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ファイルを読み込み、BOMを削除する関数
const readJsonFile = (filePath) => {
    const fileContent = fs.readFileSync(filePath, "utf8");
    return JSON.parse(fileContent.replace(/^\uFEFF/, ""));
};

const API_KEY = process.env.GEMINI_API_KEY;

// models.json から定義済みモデル一覧を読み込み（ホワイトリスト）
let localValidModels = new Map();
try {
    const modelsConfig = readJsonFile(path.join(__dirname, "..", "models.json"));
    modelsConfig.forEach(group => {
        group.models?.forEach(m => {
            if (m.id) {
                localValidModels.set(m.id, m);
                localValidModels.set(`models/${m.id}`, m);
            }
        });
    });
} catch (e) {
    console.warn("models.jsonの読み込みに失敗しました:", e.message);
}

export default async function handler(request, response) {
    const startTime = Date.now();

    if (request.method !== 'POST') {
        return response.status(405).json({ message: 'Method Not Allowed' });
    }

    // Turnstile 認証済み（署名付き Cookie あり）のリクエストのみ受け付ける
    if (!requireSession(request, response)) {
        return;
    }

    const {
        model: selectedModel,
        setting = '',
        // 全ターンをターン単位で切り詰めた抜粋を受け取る（トークン節約。組み立てはクライアント側）
        excerpt = ''
    } = request.body || {};

    const cleanSetting = String(setting || '').trim().slice(0, 100);
    // 上限は安全弁としての総量チェックのみ（ターン単位の切り詰めはクライアント側で行い、ここで後ろから切らない）
    const cleanExcerpt = String(excerpt || '').trim().slice(0, 2000);

    console.log(`[relay-title] リクエスト受信: model=${selectedModel}, settingLength=${cleanSetting.length}, excerptLength=${cleanExcerpt.length}`);

    // models.json に定義された軽量モデル以外は拒否
    const modelInfo = localValidModels.get(selectedModel);
    if (!selectedModel || !modelInfo || !modelInfo.lightweight) {
        console.warn(`[relay-title] 許可されていないモデル（軽量モデル以外）の指定: ${selectedModel}`);
        return response.status(400).json({ error: "タイトル生成では軽量モデルのみ選択できます。" });
    }

    // APIキーがない場合はエラー
    if (!API_KEY) {
        console.error("[relay-title] エラー: APIキーが設定されていません。");
        return response.status(500).json({ error: "APIキーが設定されていません。" });
    }

    if (!cleanExcerpt) {
        return response.status(400).json({ error: "物語の内容が空です。" });
    }

    const prompt = `あなたは小説のタイトルを考える編集者です。
以下の短編小説（人間とAIが交互に執筆したリレー小説）にふさわしいタイトルを3つ考えてください。

${cleanSetting ? `【世界観・設定】\n${cleanSetting}\n` : ''}
【物語の抜粋】
${cleanExcerpt}

【出力ルール】
- タイトルを3つだけ出力してください。
- 1行に1タイトル、番号や記号は付けず、タイトル文字列のみ記載してください。
- 短くキャッチーな日本語タイトル（20文字以内）にしてください。
- 抜粋はターンごとに省略されている場合があります。書かれていない展開を推測で補わないでください。
- 解説・前置き・余分な文章は一切出力しないでください。`;

    try {
        const generationConfig = {
            temperature: 0.9,
        };

        // Gemma 4またはGemini 3、Gemini 4モデルの場合、推論内容（Thinking）を抑制する設定を追加
        if (selectedModel.startsWith("gemma-4") || selectedModel.startsWith("gemini-3") || selectedModel.startsWith("gemini-4")) {
            generationConfig.thinkingConfig = {
                includeThoughts: false,
            };
        }

        const client = new GoogleGenAI({ apiKey: API_KEY });
        const API_TIMEOUT_MS = modelInfo.timeout || 20000;

        let result;
        const maxRetries = 1;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            let timer;
            try {
                console.log(`[relay-title] API呼び出し開始 (${attempt + 1}/${maxRetries + 1}): model=${selectedModel}`);

                const timeoutPromise = new Promise((_, reject) => {
                    timer = setTimeout(() => {
                        const err = new Error(`API呼び出しが${API_TIMEOUT_MS / 1000}秒以内に完了しませんでした（タイムアウト）`);
                        err.name = "TimeoutError";
                        reject(err);
                    }, API_TIMEOUT_MS);
                });

                const apiCallPromise = client.models.generateContent({
                    model: selectedModel,
                    contents: prompt,
                    config: generationConfig,
                });

                result = await Promise.race([apiCallPromise, timeoutPromise]);
                clearTimeout(timer);
                break;
            } catch (err) {
                clearTimeout(timer);
                if (err.name === "TimeoutError") {
                    console.error(`[relay-title] タイムアウト発生 (${API_TIMEOUT_MS / 1000}秒): model=${selectedModel}`);
                    throw err;
                }

                const isUnavailable = err?.status === 503 ||
                    err?.message?.includes("503") ||
                    err?.message?.includes("high demand") ||
                    err?.message?.includes("UNAVAILABLE");

                if (isUnavailable && attempt < maxRetries) {
                    console.warn(`[relay-title] モデル高負荷のため再試行します（1秒待機）`);
                    await new Promise(resolve => setTimeout(resolve, 1000));
                    continue;
                }
                throw err;
            }
        }

        // 推論パーツを除外して純粋なテキストを取得
        let text = "";
        if (result.candidates && result.candidates[0].content.parts) {
            text = result.candidates[0].content.parts
                .filter(part => !part.thought)
                .map(part => part.text)
                .join("")
                .trim();
        } else {
            text = result.text ? result.text.trim() : "";
        }

        // 余計なMarkdownコードブロック記号等があれば除去
        text = text.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/i, "").trim();

        // 行ごとに分割し、空行・余分な記号を除去して最大3候補まで取得
        const titles = text
            .split('\n')
            .map(line => line.replace(/^[\d\.\-\*\s・]+/, '').trim())
            .filter(line => line.length > 0 && line.length <= 30)
            .slice(0, 3);

        if (titles.length === 0) {
            throw new Error('タイトルが生成されませんでした。');
        }

        const elapsed = Date.now() - startTime;
        console.log(`[relay-title] 生成成功 (所要時間: ${elapsed}ms, titles: ${titles.length}件)`);

        return response.status(200).json({ titles });
    } catch (error) {
        const elapsed = Date.now() - startTime;
        console.error(`[relay-title] エラー発生 (所要時間: ${elapsed}ms):`, error.message);

        if (error.name === "TimeoutError") {
            return response.status(504).json({
                error: "AIモデルの応答がタイムアウトしました。再度お試しいただくか別のモデルをお選びください。"
            });
        }

        const isUnavailable = error?.status === 503 ||
            error?.message?.includes("503") ||
            error?.message?.includes("high demand") ||
            error?.message?.includes("UNAVAILABLE");

        if (isUnavailable) {
            return response.status(503).json({
                error: "現在モデルが混雑しています。しばらく経ってから再度お試しください。"
            });
        }

        return response.status(500).json({
            error: "タイトルの生成処理に失敗しました。"
        });
    }
}
