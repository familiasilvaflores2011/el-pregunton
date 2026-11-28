# El Preguntón 🎉

Trivia en vivo para jugar en familia: el anfitrión muestra las preguntas en la TV o el computador, y cada jugador responde desde su celular con un código de 4 números.

## Qué incluye
- Salas en vivo con puntaje por rapidez, rachas 🔥, tabla de puntajes y podio.
- 5 cuestionarios incluidos (Chile, animales, ciencia, mundo, cálculo).
- Editor para crear tus propios cuestionarios: alternativas, verdadero/falso, imagen y fragmentos de YouTube ("escucha y adivina").
- Botón "Generar con IA", protegido con la clave `ADMIN_KEY`.

## Publicar en Cloudflare
```bash
npm install
node build.mjs                          # incrusta src/app.html en el Worker
npx wrangler deploy
npx wrangler secret put ADMIN_KEY       # tu clave para la IA (y para editar cualquier cuestionario)
```
La IA usa Workers AI (incluido en el plan gratis de Cloudflare). Si prefieres Claude, agrega también el secreto `ANTHROPIC_API_KEY`.

## Archivos
- `src/worker.js`: servidor (rutas, salas `GameRoom`, biblioteca `Library`, IA)
- `src/app.html`: toda la interfaz
- `src/quizzes.js`: cuestionarios incluidos
- `dist/worker.js`: todo en un solo archivo, por si lo subes desde el panel de Cloudflare
