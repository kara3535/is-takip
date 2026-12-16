import os
import re
import json
import uuid
import logging
from datetime import datetime, time
from zoneinfo import ZoneInfo
from dotenv import load_dotenv

from telegram import Update
from telegram.ext import Application, MessageHandler, CommandHandler, filters, ContextTypes
from google import genai
from google.genai import types
from supabase import create_client, Client

load_dotenv()

logging.basicConfig(format="%(asctime)s - %(levelname)s - %(message)s", level=logging.INFO)
logger = logging.getLogger(__name__)

TELEGRAM_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN")
ALLOWED_CHAT_ID = os.getenv("ALLOWED_CHAT_ID")
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY")
SUPABASE_URL = os.getenv("SUPABASE_URL")
SUPABASE_KEY = os.getenv("SUPABASE_KEY")
TZ = ZoneInfo("Europe/Istanbul")

ai_client = genai.Client(api_key=GEMINI_API_KEY)
supabase: Client = create_client(SUPABASE_URL, SUPABASE_KEY)

SYSTEM_PROMPT = """
Sen bir mühendislik ve iş takip asistanısın. Kullanıcının sesli veya yazılı mesajını analiz et ve aşağıdaki JSON formatında döndür.
Mevcut açık görevler listesi bağlam olarak verilecektir.

Kurallar:
1. "action":
   - "add": Yeni görev veya görev listesi ekleniyorsa.
   - "complete": Mevcut bir veya birden fazla görevin bittiği söyleniyorsa (Kod ID numarasından veya görev içeriğinden eşleştir).
   - "query": Durum soruluyorsa.
2. Etiketleme ("assignee") Kuralı:
   - Görev metninde veya bağlamında "Ferrini" (veya "Ferini") geçiyorsa "assignee" alanını KESİNLİKLE "SKS (Ferrini)" yap.
   - Geçmiyorsa ilgili departman/etiketi belirle (ör: "CAD / Tasarım", "CAM / CNC", "3B Yazıcı", "Satın Alma" veya ilgili kişi adı; yoksa "Genel").
3. Tamamlanan görevlerde mevcut listedeki tam "code_id" (ör: 101) değerini döndür.

Sadece geçerli JSON döndür:
{
  "action": "add" | "complete" | "query",
  "new_tasks": [
    {"title": "Görev açıklaması", "assignee": "Etiket veya SKS (Ferrini)"}
  ],
  "completed_code_ids": [101, 102],
  "reply_summary": "Kullanıcıya Telegram'dan dönülecek kısa, net onay mesajı"
}
"""

def normalize_tag(title: str, assignee: str) -> str:
    combined = f"{title or ''} {assignee or ''}".lower()
    if "ferrini" in combined or "ferini" in combined:
        return "SKS (Ferrini)"
    return assignee or "Genel"

def is_authorized(update: Update) -> bool:
    chat_id = str(update.effective_chat.id)
    if not ALLOWED_CHAT_ID:
        logger.warning(f"YETKİLENDİRME BEKLİYOR -> Senin Chat ID'n: {chat_id} (.env dosyasına ekle)")
        return False
    return chat_id == str(ALLOWED_CHAT_ID)

def get_open_tasks():
    res = supabase.table("tasks").select("code_id, title, assignee, carryover_count").eq("status", "pending").order("code_id").execute()
    return res.data or []

def get_next_code_id() -> int:
    res = supabase.table("tasks").select("code_id").order("code_id", desc=True).limit(1).execute()
    if res.data:
        return res.data[0]["code_id"] + 1
    return 101

async def process_with_gemini(user_text: str = None, audio_bytes: bytes = None, mime_type: str = "audio/ogg"):
    open_tasks = get_open_tasks()
    context_str = f"Mevcut Açık Görevler:\n{json.dumps(open_tasks, ensure_ascii=False)}"
    
    contents = [SYSTEM_PROMPT, context_str]
    if audio_bytes:
        contents.append(types.Part.from_bytes(data=audio_bytes, mime_type=mime_type))
        contents.append("Bu ses kaydını çöz ve yukarıdaki JSON kurallarına göre yapılandır.")
    else:
        contents.append(f"Kullanıcı Mesajı: {user_text}")

    response = ai_client.models.generate_content(
        model="gemini-2.5-flash",
        contents=contents,
        config=types.GenerateContentConfig(response_mime_type="application/json")
    )
    return json.loads(response.text)

async def execute_ai_actions(parsed: dict) -> str:
    action = parsed.get("action")
    messages = []

    if action == "add" and parsed.get("new_tasks"):
        next_id = get_next_code_id()
        today_str = datetime.now(TZ).strftime("%Y-%m-%d")
        rows = []
        for idx, t in enumerate(parsed["new_tasks"]):
            cid = next_id + idx
            final_tag = normalize_tag(t["title"], t.get("assignee", "Genel"))
            rows.append({
                "code_id": cid,
                "title": t["title"],
                "assignee": final_tag,
                "status": "pending",
                "due_date": today_str,
                "carryover_count": 0,
                "image_urls": []
            })
            badge = f"🏷️ **{final_tag}**" if final_tag == "SKS (Ferrini)" else f"_({final_tag})_"
            messages.append(f"➕ **#{cid}** | {t['title']} {badge}")
        supabase.table("tasks").insert(rows).execute()

    elif action == "complete" and parsed.get("completed_code_ids"):
        now_iso = datetime.now(TZ).isoformat()
        for cid in parsed["completed_code_ids"]:
            supabase.table("tasks").update({"status": "completed", "completed_at": now_iso}).eq("code_id", cid).execute()
            messages.append(f"✅ **#{cid}** tamamlandı olarak işaretlendi.")

    if messages:
        return "\n".join(messages)
    return parsed.get("reply_summary", "İşlem tamamlandı.")

async def cmd_start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update):
        await update.message.reply_text(f"Yetkisiz erişim. Chat ID: `{update.effective_chat.id}`", parse_mode="Markdown")
        return
    await update.message.reply_text(
        "🤖 **İş Takip Asistanı Aktif!**\n\n"
        "• Sesli veya yazılı görev gönder -> Otomatik `#101`, `#102` olarak ekler.\n"
        "• İçinde **Ferrini** geçen her iş otomatik **SKS (Ferrini)** etiketlenir.\n"
        "• `101 bitti` -> Tamamlandı işaretler.\n"
        "• `/liste` -> Açık görevleri listeler.\n"
        "• `/ozet` -> Gün sonu özetini getirir.",
        parse_mode="Markdown"
    )

async def cmd_list(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update):
        return
    open_tasks = get_open_tasks()
    if not open_tasks:
        await update.message.reply_text("✅ Açık görev bulunmuyor.")
        return
    lines = ["📋 **AÇIK GÖREVLER**\n"]
    for t in open_tasks:
        tag = normalize_tag(t["title"], t.get("assignee"))
        carry = f" ⚠️ _(Devir: {t['carryover_count']}g)_" if (t.get("carryover_count") or 0) > 0 else ""
        lines.append(f"• **#{t['code_id']}** | {t['title']} [{tag}]{carry}")
    await update.message.reply_text("\n".join(lines), parse_mode="Markdown")

async def cmd_summary(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update):
        return
    await evening_summary(context)

async def handle_voice(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update):
        await update.message.reply_text(f"Yetkisiz erişim. Chat ID: `{update.effective_chat.id}`", parse_mode="Markdown")
        return

    status_msg = await update.message.reply_text("🎙️ Ses kaydı analiz ediliyor...")
    voice_file = await update.message.voice.get_file()
    audio_bytes = bytes(await voice_file.download_as_bytearray())

    parsed = await process_with_gemini(audio_bytes=audio_bytes)
    reply_text = await execute_ai_actions(parsed)
    await status_msg.edit_text(reply_text, parse_mode="Markdown")

async def handle_text(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update):
        await update.message.reply_text(f"Yetkisiz erişim. Chat ID: `{update.effective_chat.id}`", parse_mode="Markdown")
        return

    parsed = await process_with_gemini(user_text=update.message.text)
    reply_text = await execute_ai_actions(parsed)
    await update.message.reply_text(reply_text, parse_mode="Markdown")

async def handle_photo(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_authorized(update):
        return

    caption = update.message.caption or ""
    if not caption and update.message.reply_to_message:
        caption = update.message.reply_to_message.text or ""

    match = re.search(r"#?(\d{3,})", caption)
    if not match:
        await update.message.reply_text("⚠️ Fotoğrafın hangi göreve ekleneceğini anlamadım. Açıklamaya **#101** gibi Kod ID yazarak tekrar gönder.", parse_mode="Markdown")
        return

    code_id = int(match.group(1))
    task_res = supabase.table("tasks").select("id, title, image_urls").eq("code_id", code_id).execute()
    if not task_res.data:
        await update.message.reply_text(f"❌ **#{code_id}** numaralı görev bulunamadı.", parse_mode="Markdown")
        return

    task = task_res.data[0]
    photo = update.message.photo[-1]
    file = await photo.get_file()
    img_bytes = bytes(await file.download_as_bytearray())

    file_path = f"task_{code_id}_{uuid.uuid4().hex[:8]}.jpg"
    supabase.storage.from_("task-attachments").upload(file_path, img_bytes, {"content-type": "image/jpeg"})
    public_url = supabase.storage.from_("task-attachments").get_public_url(file_path)

    updated_urls = (task.get("image_urls") or []) + [public_url]
    supabase.table("tasks").update({"image_urls": updated_urls}).eq("code_id", code_id).execute()

    await update.message.reply_text(f"📎 Fotoğraf **#{code_id}** ({task['title']}) görevine iliştirildi.", parse_mode="Markdown")

async def morning_briefing(context: ContextTypes.DEFAULT_TYPE):
    if not ALLOWED_CHAT_ID:
        return
    open_tasks = get_open_tasks()
    if not open_tasks:
        await context.bot.send_message(chat_id=ALLOWED_CHAT_ID, text="☀️ **Günaydın!** Dünden devreden açık görev bulunmuyor.", parse_mode="Markdown")
        return

    lines = ["☀️ **GÜNAYDIN — GÜNLÜK & DEVREDEN İŞLER**\n"]
    for t in open_tasks:
        tag = normalize_tag(t["title"], t.get("assignee"))
        new_carry = (t.get("carryover_count") or 0) + 1
        supabase.table("tasks").update({"carryover_count": new_carry, "assignee": tag}).eq("code_id", t["code_id"]).execute()
        carry_badge = f" ⚠️ _(Devir: {new_carry} gün)_" if new_carry > 0 else ""
        lines.append(f"• **#{t['code_id']}** | {t['title']} [{tag}]{carry_badge}")

    await context.bot.send_message(chat_id=ALLOWED_CHAT_ID, text="\n".join(lines), parse_mode="Markdown")

async def evening_summary(context: ContextTypes.DEFAULT_TYPE):
    if not ALLOWED_CHAT_ID:
        return
    today_str = datetime.now(TZ).strftime("%Y-%m-%d")
    completed = supabase.table("tasks").select("code_id, title").eq("status", "completed").gte("completed_at", f"{today_str}T00:00:00").execute().data or []
    pending = get_open_tasks()

    lines = [f"📊 **GÜN SONU ÖZETİ ({today_str})**\n", f"✅ **Tamamlanan ({len(completed)}):**"]
    lines.extend([f"  - #{t['code_id']} {t['title']}" for t in completed] or ["  - Bugün tamamlanan kayıt yok."])
    lines.append(f"\n⏳ **Yarına Devredecekler ({len(pending)}):**")
    lines.extend([f"  - #{t['code_id']} {t['title']}" for t in pending] or ["  - Tüm işler tamamlandı!"])

    await context.bot.send_message(chat_id=ALLOWED_CHAT_ID, text="\n".join(lines), parse_mode="Markdown")

def main():
    app = Application.builder().token(TELEGRAM_TOKEN).build()

    app.add_handler(CommandHandler("start", cmd_start))
    app.add_handler(CommandHandler("liste", cmd_list))
    app.add_handler(CommandHandler("ozet", cmd_summary))
    app.add_handler(MessageHandler(filters.VOICE, handle_voice))
    app.add_handler(MessageHandler(filters.PHOTO, handle_photo))
    app.add_handler(MessageHandler(filters.TEXT & ~filters.COMMAND, handle_text))

    app.job_queue.run_daily(morning_briefing, time=time(hour=8, minute=30, tzinfo=TZ))
    app.job_queue.run_daily(evening_summary, time=time(hour=21, minute=0, tzinfo=TZ))

    logger.info("Telegram İş Takip Botu çalışıyor...")
    app.run_polling()

if __name__ == "__main__":
    main()
