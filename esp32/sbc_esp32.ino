/*
  SBC – Smart Box Control | ESP32 firmware
  يتصل بالويفي، يسأل الخادم كل ثانيتين عن الحالة المطلوبة،
  يشغّل/يطفئ الريليهات، ويرسل الحالة الحقيقية.
  لا يحتاج مكتبات خارجية (Arduino-ESP32 فقط).
  ⚠️ الكهرباء 220V خطيرة: التوصيل لشخص يعرف الكهرباء، والريليهات
     تبدأ دائمًا مطفأة عند الإقلاع.
*/
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoOTA.h>

// ============ عدّل هذه الأسطر فقط ============
const char* WIFI_SSID     = "اسم_الويفي";
const char* WIFI_PASSWORD = "كلمة_مرور_الويفي";
const char* SERVER_URL    = "https://sbc-backend.onrender.com"; // رابط الخادم بعد النشر
const char* DEVICE_KEY    = "نفس_DEVICE_KEY_في_الخادم";
const char* USER_ID       = "";  // اتركه فارغًا لأول حساب، أو ضع userId من /api/me
// =============================================

// أغلب لوحات Relay تشتغل بـ LOW. إن اشتغلت عكسيًا اجعلها false.
const bool RELAY_ACTIVE_LOW = true;
const int STATUS_LED = 2;      // LED اللوحة
const int BUTTON_PIN = 13;     // زر يدوي اختياري: يبدّل الريليه 1 محليًا (وصل بين 13 و GND)

struct Relay { const char* id; int pin; bool on; };
Relay relays[] = {
  {"d1", 26, false},  // نور الصالون
  {"d2", 27, false},  // مقبس التلفاز
  {"d3", 14, false},  // بوابة الكراج
  {"d4", 12, false},  // مضخة الماء
};
const int N = sizeof(relays) / sizeof(relays[0]);

void applyRelay(Relay &r) {
  digitalWrite(r.pin, RELAY_ACTIVE_LOW ? (r.on ? LOW : HIGH) : (r.on ? HIGH : LOW));
}
void allOff() { for (auto &r : relays) { r.on = false; applyRelay(r); } }

bool jsonBoolAfter(const String& s, const String& key, int from = 0) {
  int i = s.indexOf(key, from); if (i < 0) return false;
  return s.indexOf("ON", i) >= 0 && s.indexOf("ON", i) < i + 40;
}

unsigned long lastBeat = 0, lastBtn = 0;
bool lastBtnState = HIGH;

void heartbeat() {
  if (WiFi.status() != WL_CONNECTED) return;
  WiFiClientSecure client;
  client.setInsecure(); // بسيط للتجربة؛ للإنتاج الأفضل تثبيت شهادة الخادم
  HTTPClient http;
  String url = String(SERVER_URL) + "/api/device/heartbeat";
  if (!http.begin(client, url)) return;
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Key", DEVICE_KEY);
  http.setTimeout(8000);
  String body = "{";
  if (strlen(USER_ID)) body += "\"userId\":\"" + String(USER_ID) + "\",";
  body += "\"relays\":[";
  for (int i = 0; i < N; i++) {
    if (i) body += ",";
    body += "{\"id\":\"" + String(relays[i].id) + "\",\"state\":\"" + (relays[i].on ? "ON" : "OFF") + "\"}";
  }
  body += "]}";
  int code = http.POST(body);
  if (code == 200) {
    String resp = http.getString();
    for (auto &r : relays) {
      int i = resp.indexOf(String("\"id\":\"") + r.id + "\"");
      if (i >= 0) {
        bool want = jsonBoolAfter(resp, "\"desiredState\"", i);
        if (want != r.on) { r.on = want; applyRelay(r); Serial.printf("%s -> %s\n", r.id, want ? "ON" : "OFF"); }
      }
    }
    digitalWrite(STATUS_LED, HIGH);
  } else {
    Serial.printf("heartbeat HTTP %d\n", code);
    digitalWrite(STATUS_LED, LOW);
  }
  http.end();
}

void setup() {
  Serial.begin(115200);
  pinMode(STATUS_LED, OUTPUT);
  pinMode(BUTTON_PIN, INPUT_PULLUP);
  for (auto &r : relays) { pinMode(r.pin, OUTPUT); }
  allOff(); // أمان: كل شيء مطفأ عند الإقلاع
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("WiFi");
  while (WiFi.status() != WL_CONNECTED) { delay(500); Serial.print("."); }
  Serial.println("\nIP: " + WiFi.localIP().toString());
  ArduinoOTA.setHostname("sbc-esp32");
  ArduinoOTA.begin(); // تحديث لاسلكي من Arduino IDE
  heartbeat();
}

void loop() {
  ArduinoOTA.handle();
  if (WiFi.status() != WL_CONNECTED) { WiFi.reconnect(); delay(1000); return; }
  // زر يدوي: تبديل الريليه 1 (يُرسل للخادم في النبضة التالية)
  bool b = digitalRead(BUTTON_PIN);
  if (b == LOW && lastBtnState == HIGH && millis() - lastBtn > 300) {
    lastBtn = millis();
    relays[0].on = !relays[0].on; applyRelay(relays[0]);
    heartbeat();
  }
  lastBtnState = b;
  if (millis() - lastBeat > 2000) { lastBeat = millis(); heartbeat(); }
}
