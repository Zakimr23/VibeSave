#!/data/data/com.termux/files/usr/bin/bash
set -e

echo "=== Setup VibeSave untuk Termux ==="
pkg update -y
pkg install -y nodejs python ffmpeg

echo "=== Menginstal yt-dlp & spotdl ==="
pip install --upgrade yt-dlp spotdl

echo "=== Menginstal dependensi Node.js ==="
npm install

echo "=== Membuat folder downloads ==="
mkdir -p downloads

echo ""
echo "Setup selesai! Jalankan aplikasi dengan:"
echo "  npm start"
echo "Lalu buka browser ke: http://localhost:3456"
