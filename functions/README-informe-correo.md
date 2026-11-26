# Informe de estado de camiones por correo

Envío automático por correo del detalle de los camiones con orden de trabajo
activa. Corre en **Firebase Cloud Functions** (no en la app), por lo que sale
solo aunque nadie tenga la app abierta.

- **Lunes 10:00** (hora de Chile): siempre.
- **Martes a sábado 10:00**: solo si el día anterior hubo movimiento (una orden
  creada, editada o cerrada, una observación del supervisor, una bitácora o un
  checklist con falla).
- **Domingo**: nunca.
- **Asunto fijo**: `Informe estado de Camiones`.
- **Destinatarios y activado**: se configuran en la app, en
  **Configuración → Informe por correo** (se guardan en `config/email`).

## Requisito previo

Cloud Functions necesita el **plan Blaze** de Firebase (pago por uso). Para este
volumen (un correo al día, lectura de pocos documentos) el costo real es
prácticamente cero: queda dentro de la capa gratuita mensual. Se activa en la
consola de Firebase, en Facturación, agregando una tarjeta. Puedes fijar un
presupuesto con alerta para quedar tranquilo.

## 1. Instalar la CLI de Firebase (una sola vez)

```bash
npm install -g firebase-tools
firebase login
```

## 2. Enlazar el proyecto

Desde la raíz del repositorio (donde está `firebase.json`):

```bash
firebase use --add    # elige tu proyecto de Firebase
```

## 3. Cargar las credenciales del correo saliente (secretos)

El envío usa un servidor SMTP. La opción más simple es una cuenta de Gmail con
**contraseña de aplicación** (requiere verificación en dos pasos activada; la
contraseña de app son 16 caracteres que entrega Google). También sirve el SMTP
de tu proveedor de correo, o un servicio como Brevo/SendGrid (mejor entrega).

```bash
firebase functions:secrets:set SMTP_HOST    # ej: smtp.gmail.com
firebase functions:secrets:set SMTP_PORT    # ej: 587  (465 si es SSL)
firebase functions:secrets:set SMTP_USER    # ej: tucorreo@gmail.com
firebase functions:secrets:set SMTP_PASS    # la contraseña de aplicación
firebase functions:secrets:set SMTP_FROM    # remitente; opcional, por defecto usa SMTP_USER
```

Opcional, para habilitar el envío de prueba manual:

```bash
firebase functions:secrets:set TEST_TOKEN   # inventa una clave, ej: prueba2026
```

## 4. Desplegar

```bash
firebase deploy --only functions
```

La primera vez, Firebase pedirá habilitar algunas APIs (Cloud Functions, Cloud
Scheduler, etc.); acepta. Al terminar queda creada la tarea programada
`informeCamiones` y, si definiste `TEST_TOKEN`, la URL de prueba
`informeCamionesTest`.

> Las reglas de Firestore y el hosting se despliegan como siempre
> (`firebase deploy`). No hubo cambios en las reglas para esta función.

## 5. Configurar los destinatarios en la app

En la app: **Configuración → Informe por correo**. Activa el envío, agrega los
correos y guarda. Si está desactivado o no hay destinatarios, la función no
envía nada.

## 6. Probar sin esperar al horario

Si definiste `TEST_TOKEN`, abre en el navegador (reemplaza región, proyecto y
token):

```
https://REGION-TU_PROYECTO.cloudfunctions.net/informeCamionesTest?token=TU_TOKEN
```

La URL exacta aparece en la salida de `firebase deploy`. Esto arma y envía el
correo de inmediato con los datos reales, ignorando la condición del día.

## Notas

- La hora y la detección del "día anterior" usan la zona `America/Santiago`, con
  ajuste automático de horario de verano.
- La detección de actividad se apoya en el campo `updatedAt` de cada orden, que
  la app estampa en cada guardado (orden nueva, documento/gasto agregado,
  observación, cambio de estado o cierre), más la bitácora y los checklists con
  falla del día.
- Para cambiar el horario, edita el `schedule` en `functions/index.js`
  (formato cron) y vuelve a desplegar.
- Ver registros de ejecución: `firebase functions:log` o la consola de Firebase.
