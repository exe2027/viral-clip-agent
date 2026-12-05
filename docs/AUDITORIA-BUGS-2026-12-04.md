# Auditoría AVC — por qué pasan los bugs y cuellos (2026-12-04)

## Causas raíz, por impacto
1. **Fuentes de verdad duplicadas**: cuota/días/espaciado/warmup/SEO viven en
   settings D1, defaults TS, limits.yaml y defaults Python, con semánticas
   distintas («plan» = techo 5 en TS, piso 3 en Python). Cada regla nueva se
   aplica en un sitio y el otro sigue frenando (día libre Python pese a
   descanso 0; puente panel→cerebro descartaba topes por nombre de clave).
2. **Gates en serie sin funnel**: ~24 vetos (viralidad, SEO por plataforma,
   gate v2, cuota evaluada 4 veces, espaciado, cross-platform, cupo
   influencer). Sin contadores por motivo, un canal en cero no dice qué
   veto lo mató. 7 gates al 90% = 48% de paso compuesto.
3. **Fallos silenciosos por diseño**: ~237 `.catch(() => …)` en el Worker y
   399 `except Exception` en Python. «Nunca tumba el ciclo» se implementó
   como «nunca se entera nadie» (Gemini 429 = paquete vacío; siembra de
   influencers abortada sin log; error D1 leído como «0 publicables»).
4. **Datos semilla sin reconciliación**: influencers YAML→D1 no existía;
   4 EN faltaban en D1 y nadie lo vio. La siembra nueva solo crea, no
   corrige deriva, y un fallo abortaba el resto.
5. **Presupuestos compartidos sin reserva por idioma**: VOD, auto-enqueue y
   revalidación consumían ES primero; EN quedó 6 días en cero con cuentas
   sanas. Intercalado hoy; residual: cursor VOD se guarda al final.
6. **Tests unitarios sin contrato entre piezas**: 165 archivos Python y 72
   Worker, pero el Worker no corre en ningún CI y ningún deploy exige verde.
   Features con generador testeado y caller inexistente (portadas/hashtags/
   tags) pasaban «verificadas». Falta el golden e2e de publicación simulada.
7. **Deploy sin verificar salida**: health 200 ≠ publica. Árbol local y
   origin divergen (snapshots por conector); desplegar del árbol equivocado
   es indistinguible de desplegar bien.
8. **Generación inerte**: «sabías que» automático sin temas con fuente ni
   FISH_API_KEY en el runner: el camino existe y nunca produce.

## Arreglado hoy (2026-12-04, esta auditoría)
- Revalidación espejo del gate: caption falso ya no cierra el clip;
  rechazado v2 sigue cerrado; error de descarga ya no enfría 24 h;
  SEO EN solo TikTok+YouTube también en revalidación.
- Día libre Python respeta `rest_day_per_week: 0`.
- Siembra de influencers por entrada: un fallo no aborta el resto y deja
  evento `siembra_influencer_fallo`.
- Puente panel→cerebro: alias de claves del Worker (topes ya no se pierden).
- Verificador honesto: `degraded` distingue error D1 de cero real;
  programados solo cuentan dentro de 24 h en la proyección.

## Queda como decisión / siguiente paso
- a) Golden e2e de publicación simulada en CI + Worker en CI bloqueante.
- b) Contrato único de cuota (fixture canónico TS/YAML/Python) y una sola
  función de capacidad efectiva.
- c) Funnel de gates con contadores por motivo y alerta fuera del panel
  (Telegram ya existe).
