require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const path = require('path');
const { Storage } = require('@google-cloud/storage');
const app = express();

app.use(express.json({ limit: '5mb' }));
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

const storage   = new Storage();
const bucketName = process.env.GCS_BUCKET || 'firmas-images';

const pool = mysql.createPool({
    host: process.env.DB_HOST || '34.162.109.112',
    port: process.env.DB_PORT || 3307,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASS || 'Logyser2025',
    database: process.env.DATABASE || 'Desplegables',
    connectionLimit: 25,
    waitForConnections: true,
    queueLimit: 50
});

// ─── Helpers compartidos ──────────────────────────────────────────────────────
const formatPrice  = (val) => new Intl.NumberFormat('es-CO', {
    style: 'currency', currency: 'COP', minimumFractionDigits: 0
}).format(val);
const formatNumber = (val) => parseFloat((val || 0).toFixed(2));

// ─── Cache en memoria para recibos (TTL: 5 min) ───────────────────────────────
const reciboCache = new Map();
const CACHE_TTL   = 5 * 60 * 1000;

function cachePut(key, data) {
    reciboCache.set(key, { data, ts: Date.now() });
    if (reciboCache.size > 500) {
        const now = Date.now();
        for (const [k, v] of reciboCache)
            if (now - v.ts > CACHE_TTL) reciboCache.delete(k);
    }
}
function cacheGet(key) {
    const entry = reciboCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.ts > CACHE_TTL) { reciboCache.delete(key); return null; }
    return entry.data;
}

app.get('/recibo/:id', async (req, res) => {
    try {
        const idRecibo = req.params.id;

        // ─── Cache hit ────────────────────────────────────────────────────────────
        const cached = cacheGet(idRecibo);
        if (cached) return res.render('recibo', { ...cached, formatPrice, formatNumber });

        // ─── Ambas consultas en paralelo ──────────────────────────────────────────
        const [[reciboRows], [serviciosRows]] = await Promise.all([
            pool.execute(`
            SELECT
                r.IdRecibo,
                r.\`Consecutivo Recibo\`,
                r.Operación,
                r.Usuario,
                r.Fecha,
                r.Nit,
                r.Telefono,
                r.Email,
                r.Observaciones,
                r.Retefuente,
                r.ReteIVA,
                r.ReteICA,
                mc.\`Razón social\`        AS Nombres,
                v.retefuente,
                v.reteiva,
                v.reteica,
                v.total                   AS TotalVista,
                v.iva                     AS IvaVista
            FROM Dynamic_Recibos r
            LEFT JOIN Maestro_Clientes mc
                ON mc.\`Código\` = r.Nit
            LEFT JOIN vista_recibos_appsheet v
                ON v.idrecibo = r.IdRecibo
            WHERE r.IdRecibo = ?`,
                [idRecibo]
            ),
            pool.execute(`
            SELECT
                s.\`Proveedor Texto\`,
                s.Vehiculo,
                s.Unidad,
                s.Cantidad,
                s.\`Valor Unitario\`,
                s.\`Hora Inicio\`,
                s.\`Forma De Pago\`,
                ca.Actividad              AS ActividadNombre,
                mp.Placa                  AS PlacaReal,
                fp.\`Forma de Pago\`      AS FormaPagoNombre,
                carea.AREA                AS AreaNombre,
                mt.Transportadora         AS TransportadoraNombre,
                COALESCE(s.\`Proveedor Texto\`, mp2.Proveedor) AS ProveedorNombre
            FROM Dynamic_Servicios s
            LEFT JOIN Config_Actividad ca
                ON ca.ID = s.Actividad
            LEFT JOIN Maestro_Placas mp
                ON mp.ID = s.PL1
            LEFT JOIN Config_Forma_Pago fp
                ON fp.ID = s.\`Forma De Pago\`
            LEFT JOIN Config_Area carea
                ON carea.ID = s.Area
            LEFT JOIN Maestro_Transportadora mt
                ON mt.ID = s.Transportadora
            LEFT JOIN Maestro_Proveedor mp2
                ON mp2.ID = s.Proveedor
            WHERE s.IdRecibo = ?
            ORDER BY s.\`Hora Inicio\` ASC`,
                [idRecibo]
            )
        ]);

        if (reciboRows.length === 0) return res.status(404).send('Recibo no encontrado');
        const r = reciboRows[0];

        // ─── 3. Filtrar servicios con Forma De Pago = 0/null o "Anulado" ─────────
        const serviciosFiltrados = serviciosRows.filter(s => {
            const fp = s['Forma De Pago'];
            const fpNombre = (s.FormaPagoNombre || '').toLowerCase();
            return fp && Number(fp) !== 0 && !fpNombre.includes('anulado');
        });

        // ─── 4. Datos del servicio más reciente para el encabezado del recibo ───
        const ultimoServicio = serviciosFiltrados.length > 0
            ? serviciosFiltrados[serviciosFiltrados.length - 1]
            : null;

        // ─── 5. Fecha mínima de Hora Inicio entre servicios ──────────────────────
        const fechasInicio = serviciosFiltrados
            .map(s => s['Hora Inicio'])
            .filter(f => f != null);
        const fechaMinimaServicio = fechasInicio.length > 0
            ? new Date(Math.min(...fechasInicio.map(f => new Date(f))))
            : (r.Fecha || new Date());

        // ─── 6. Consecutivo final ─────────────────────────────────────────────────
        const consecutivoFinal = (r['Consecutivo Recibo'] && r['Consecutivo Recibo'].trim() !== '')
            ? r['Consecutivo Recibo']
            : r.IdRecibo;

        // ─── 7. Renderizar la vista de recibo ─────────────────────────────────────
        const templateData = {
            r,
            serviciosRows: serviciosFiltrados,
            ultimoServicio,
            fechaMinimaServicio: fechaMinimaServicio.toLocaleString('es-CO'),
            hora: r.Fecha ? new Date(r.Fecha).toLocaleString('es-CO') : '',
            consecutivoFinal,
            subtotal: serviciosFiltrados.reduce((acc, s) => acc + ((s.Cantidad || 0) * (s['Valor Unitario'] || 0)), 0)
        };
        cachePut(idRecibo, templateData);
        res.render('recibo', { ...templateData, formatPrice, formatNumber });

    } catch (error) {
        console.error(error);
        res.status(500).send(`Error: ${error.message}`);
    }
});

// ─── Ruta por Consecutivo ─────────────────────────────────────────────────────
app.get('/consecutivo/:nro', async (req, res) => {
    try {
        const nroConsecutivo = req.params.nro;

        const [rows] = await pool.execute(
            'SELECT IdRecibo FROM Dynamic_Recibos WHERE `Consecutivo Recibo` = ?',
            [nroConsecutivo]
        );

        if (rows.length === 0) {
            return res.status(404).send('Error: El número de consecutivo no existe.');
        }

        res.redirect(`/recibo/${rows[0].IdRecibo}`);

    } catch (error) {
        console.error(error);
        res.status(500).send(`Error: ${error.message}`);
    }
});

// ─── Helpers ──────────────────────────────────────────────────────────────────
const formatDateTime = (date) => {
    if (!date) return '';
    const d = new Date(date);
    const day   = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const year  = d.getFullYear();
    const hour  = String(d.getHours()).padStart(2, '0');
    const sec   = String(d.getSeconds()).padStart(2, '0');
    return `${day}-${month}-${year} ${hour}:${sec}`;
};

// ─── Ruta por IdServicio ───────────────────────────────────────────────────────
app.get('/servicio/:idServicio', async (req, res) => {
    try {
        const idServicio = req.params.idServicio;

        const [rows] = await pool.execute(`
            SELECT
                s.IdServicio,
                s.IdRecibo,
                s.Estado,
                s.Usuario,
                s.Area,
                s.Fecha,
                s.Transportadora,
                s.Proveedor,
                s.\`Proveedor Texto\`,
                s.Actividad,
                s.Vehiculo,
                s.Remolque,
                s.PL1,
                s.Unidad,
                s.Cantidad,
                s.\`Valor Unitario\`,
                s.Origen,
                s.Destino,
                s.Manifiesto,
                s.\`Hora Inicio\`,
                s.\`Hora Final\`,
                s.\`Forma De Pago\`,
                s.Observaciones,
                s.Notas,
                s.Firma_Recibido,
                -- Del recibo padre
                r.\`Consecutivo Recibo\`  AS ConsecutivoRecibo,
                r.Operación,
                r.\`Cliente a Facturar\`  AS ClienteAFacturar,
                r.Nit,
                r.Telefono,
                r.Email,
                -- Nombre del cliente desde Maestro_Clientes
                mc.\`Razón social\`        AS NombreCliente,
                -- Textos legibles desde tablas maestras
                a.AREA                    AS NombreArea,
                t.Transportadora          AS NombreTransportadora,
                act.Actividad             AS NombreActividad,
                p.Placa                   AS NombrePlaca,
                -- Porcentaje IVA
                (SELECT Porcentaje FROM Config_Impuestos
                 WHERE Concepto = 'IVA' LIMIT 1) AS PorcentajeIva
            FROM Dynamic_Servicios s
            LEFT JOIN Dynamic_Recibos r   ON r.IdRecibo   = s.IdRecibo
            LEFT JOIN Maestro_Clientes mc ON mc.\`Código\` = r.Nit
            LEFT JOIN Config_Area a       ON a.ID          = s.Area
            LEFT JOIN Maestro_Transportadora t ON t.ID     = s.Transportadora
            LEFT JOIN Config_Actividad act ON act.ID       = s.Actividad
            LEFT JOIN Maestro_Placas p    ON p.ID          = s.PL1
            WHERE s.IdServicio = ?`,
            [idServicio]
        );

        if (rows.length === 0) return res.status(404).send('Servicio no encontrado');

        const d        = rows[0];
        const subtotal = (d.Cantidad || 0) * (d['Valor Unitario'] || 0);
        const iva      = subtotal * (d.PorcentajeIva || 0);
        const totalPago = subtotal + iva;

        const clienteMostrar = (d['Forma De Pago'] == 3)
            ? (d.ClienteAFacturar || d.NombreCliente || '')
            : (d.Nit ? String(d.Nit) : '');

        res.render('servicio', {
            d,
            subtotal,
            iva,
            totalPago,
            clienteMostrar,
            fechaPie:      formatDateTime(d.Fecha),
            fechaCabecera: formatDateTime(d['Hora Inicio']),
            firmaGuardada: d.Firma_Recibido || null,
            formatPrice
        });

    } catch (err) {
        console.error(err);
        res.status(500).send(err.message);
    }
});

// ─── Guardar firma en bucket y actualizar Firma_Recibido ─────────────────────
app.post('/guardar-firma', async (req, res) => {
    const { idServicio, firmaB64 } = req.body;
    const fileName = `credito_${idServicio}/firma_${idServicio}.png`;
    const urlFirma = `https://storage.googleapis.com/${bucketName}/${fileName}`;

    try {
        const bucket = storage.bucket(bucketName);
        const file   = bucket.file(fileName);
        const buffer = Buffer.from(firmaB64.split(',')[1], 'base64');

        await file.save(buffer, { contentType: 'image/png', resumable: false });

        await pool.execute(
            'UPDATE Dynamic_Servicios SET Firma_Recibido = ? WHERE IdServicio = ?',
            [urlFirma, idServicio]
        );

        res.json({ success: true, url: urlFirma });

    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// ─── Servidor ─────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 8080;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`--------------------------------------------------`);
    console.log(`Servidor Logyser en línea en puerto ${PORT}`);
    console.log(`--------------------------------------------------`);
});
