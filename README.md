# QuizFreeOnline — versión online

Aplicación web tipo Mentimeter para preguntas y votaciones en tiempo real.

## Stack

- Node.js + Express
- Socket.IO para tiempo real
- PostgreSQL para datos persistentes
- XLSX/CSV para importar preguntas
- Compatible con Render

## Ejecutar localmente

Requisitos: Node.js 18+ y PostgreSQL.

1. Instalar dependencias:
   npm install

2. Configurar:
   DATABASE_URL=postgresql://usuario:password@localhost:5432/quizfreeonline

3. Iniciar:
   npm start

## Formato de preguntas

CSV/XLSX:

question,type,options

"¿Cuál es tu color favorito?",single,"Rojo|Azul|Verde"
"¿Qué temas te interesan?",multiple,"Tecnología|Educación|Negocios"

También acepta columnas en español: pregunta, tipo, opciones.

## Publicar en Render

El archivo render.yaml deja configurado el servicio web.
Hay que crear una base PostgreSQL y establecer DATABASE_URL en las variables de entorno del servicio.

## Nota

La aplicación está preparada para Internet, pero la cuenta de usuario, recuperación de contraseña,
roles, panel administrativo avanzado y dominio personalizado son una siguiente etapa.
