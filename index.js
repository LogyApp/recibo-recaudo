const express = require('express');
const mysql = require('mysql2/promise');
const app = express();

const pool = mysql.createPool({
    host: '34.162.109.112',
    port: 3307,
    user: 'root',
    password: 'Logyser2025',
    database: 'Desplegables',
    connectionLimit: 10,
    waitForConnections: true
});

// Función para formatear las filas de servicios
function construirFilasServicios(servicios) {
    return servicios.map(s => {
        const valorBase = (s.Cantidad || 0) * (s['Valor Unitario'] || 0);

        const f = (n) => new Intl.NumberFormat('es-CO', {
            style: 'currency',
            currency: 'COP',
            minimumFractionDigits: 0,
            maximumFractionDigits: 2
        }).format(n);

        return `<tr>
            <td>${s.ActividadNombre || ''}</td>
            <td>${s.Vehiculo || ''}</td>
            <td>${s.PlacaReal || ''}</td>
            <td>${s.FormaPagoNombre || ''}</td>
            <td>${parseFloat((s.Cantidad || 0).toFixed(2))}</td>
            <td>${s.Unidad || ''}</td>
            <td>${f(s['Valor Unitario'])}</td>
            <td>${f(valorBase)}</td>
        </tr>`;
    }).join('');
}

app.get('/recibo/:id', async (req, res) => {
    try {
        const idRecibo = req.params.id;

        // ─── 1 y 2. Ambas consultas en paralelo ──────────────────────────────────
        const [[reciboRows], [serviciosRows]] = await Promise.all([
            pool.execute(`
            SELECT
                r.IdRecibo,
                r.\`Consecutivo Recibo\`,
                r.Operación,
                r.Usuario,
                r.Fecha,
                r.\`Cliente a Facturar\`,
                r.Categoria,
                r.Nit,
                r.Telefono,
                r.Email,
                r.Modalidad,
                r.Observaciones,
                -- Nombre del cliente desde Maestro_Clientes
                mc.\`Razón social\`        AS Nombres,
                -- Totales e impuestos desde la vista ya corregida
                v.retefuente,
                v.reteiva,
                v.reteica,
                v.total                   AS TotalVista,
                v.iva                     AS IvaVista,
                v.subtotal                AS SubtotalVista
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
                s.\`Edición\`,
                -- Nombre legible de Actividad
                ca.Actividad              AS ActividadNombre,
                -- Placa real desde Maestro_Placas
                mp.Placa                  AS PlacaReal,
                -- Forma de pago legible
                fp.\`Forma de Pago\`      AS FormaPagoNombre,
                -- Area legible desde Config_Area
                carea.AREA                AS AreaNombre,
                -- Transportadora legible
                mt.Transportadora         AS TransportadoraNombre,
                -- Proveedor legible (Proveedor Texto tiene prioridad, sino JOIN)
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

        // ─── 3. Datos del servicio más reciente para el encabezado del recibo ───
        // Area, Transportadora y Proveedor se muestran del último servicio
        const ultimoServicio = serviciosRows.length > 0
            ? serviciosRows[serviciosRows.length - 1]
            : null;

        // ─── 4. Fecha mínima de Hora Inicio entre servicios ──────────────────────
        const fechasInicio = serviciosRows
            .map(s => s['Hora Inicio'])
            .filter(f => f != null);
        const fechaMinimaServicio = fechasInicio.length > 0
            ? new Date(Math.min(...fechasInicio.map(f => new Date(f))))
            : (r.Fecha || new Date());

        // ─── 5. Consecutivo final ─────────────────────────────────────────────────
        const consecutivoFinal = (r['Consecutivo Recibo'] && r['Consecutivo Recibo'].trim() !== '')
            ? r['Consecutivo Recibo']
            : r.IdRecibo;

        // ─── 6. Construcción de la URL de redirección ─────────────────────────────
        const baseUrl = "https://storage.googleapis.com/logyser-recibo-public/index.html?v=2025-09-07-15";

        const params = new URLSearchParams({
            itemsEnc:           construirFilasServicios(serviciosRows),
            consecutivoRecibo:  consecutivoFinal,
            fecha:              fechaMinimaServicio.toLocaleString('es-CO'),
            hora:               r.Fecha ? new Date(r.Fecha).toLocaleString('es-CO') : '',

            // Datos del cliente — Nombres ahora viene de Maestro_Clientes
            nombres:            r.Nombres || '',
            // Nit ahora es el código numérico real del cliente (BIGINT)
            nitCliente:         r.Nit ? String(r.Nit) : '',
            telefono:           r.Telefono || '',
            email:              r.Email || '',

            // Operación sigue en Dynamic_Recibos
            operacion:          r.Operación || '',

            // Area, Transportadora y Proveedor del servicio más reciente
            areaTexto:          ultimoServicio?.AreaNombre || '',
            transportadoraTexto: ultimoServicio?.TransportadoraNombre || '',
            proveedorTexto:     ultimoServicio?.ProveedorNombre || '',

            // Subtotal calculado en Node
            subtotal:           serviciosRows.reduce((acc, s) =>
                                    acc + ((s.Cantidad || 0) * (s['Valor Unitario'] || 0)), 0),

            // IVA, retenciones y total desde la vista corregida
            iva:                r.IvaVista || 0,
            valorRetefuente:    r.retefuente || 0,
            valorReteIVA:       r.reteiva || 0,
            valorReteICA:       r.reteica || 0,
            totalPago:          r.TotalVista || 0,

            observaciones:      r.Observaciones || '',
            idRecibo:           r.IdRecibo,
            usuario:            r.Usuario || ''
        });

        res.redirect(`${baseUrl}&${params.toString()}`);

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

// ─── Servidor ─────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 8080;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`--------------------------------------------------`);
    console.log(`Servidor Logyser en línea en puerto ${PORT}`);
    console.log(`--------------------------------------------------`);
});
