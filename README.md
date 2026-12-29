# SBC Backend
Node >=18, zero required deps. `npm start`, `npm test`.
Endpoints: GET /api/health · POST /api/auth/register|login|logout · DELETE /api/auth/account ·
GET /api/dashboard · GET /api/me · POST/PUT/DELETE /api/devices[/:id] ·
POST /api/relays/:id/on|off · POST /api/relays/all/on|off · POST /api/relays/:id/timer ·
GET/POST/DELETE /api/schedules[/:id] · GET/POST/DELETE /api/scenes[/:id] · POST /api/scenes/:id/apply ·
POST /api/device/heartbeat (X-Device-Key) · WS /ws (send {type:"auth",token}).
Env: PORT, JWT_SECRET, DEVICE_KEY, CORS_ORIGIN, TZ, DATA_FILE, MQTT_URL/USER/PASS (optional).
Deploy free: Render Blueprint via render.yaml. ESP32 sketch in esp32/. Arabic guide: دليل-الشراء-والتوصيل.md
