# Minecraft Panel

## Chalane ka tareeka
- VPS (Docker): `docker build -t mc . && docker run -d --restart unless-stopped -p 3000:3000 -p 25565:25565 -v mcdata:/data mc`
- Bina Docker (Linux, Node 20+): `npm start`
- Phir browser me `http://SERVER-IP:3000` kholo.

## Features
Console, files, Modrinth plugin installer, players, game settings, backups, playit tunnel.

## Zaroori baatein
- Hosting me Minecraft port (TCP) khulna chahiye. Vercel, Netlify jaisi web hosting par ye nahi chalega.
- `/data` par permanent volume lagao, warna redeploy par world delete ho jayega.
- Login page nahi hai. Public par `PANEL_PASSWORD` env variable zaroor set karo, warna koi bhi server control kar sakta hai.
- "Latest" version har Start/Restart par update hota hai. Pehle world ka backup lo.
- Port badlo to Docker ka `-p` bhi badlo.
