-- Private synthetic read fixture, used only after own datadir/port/marker verification.
-- Existing Backend cobros-multicanal-mariadb.sql predates the current legal inbox fields.
-- These rows reproduce the five simulated historical outcomes expected by the Portal
-- read test; no message is enqueued/sent and no provider receipt is claimed.
ALTER TABLE xsoft.t_mae_Empresa ADD COLUMN ID_TipoAbono INT DEFAULT 1,
 ADD COLUMN Fecha_Vencimiento_Licencia DATE NULL, ADD COLUMN FechaVerazEnviado DATETIME NULL;
CREATE OR REPLACE VIEW xsoft.v_adm_balance_clientes_ajustado AS
 SELECT ID_Empresa,CAST('' AS CHAR(200)) IDs_Empresa,Saldo FROM xsoft.fixture_balance;
CREATE TABLE xsoft.t_adm_TipoAbono(ID_TipoAbono INT PRIMARY KEY,Abona_Licencia_Mensual INT);
ALTER TABLE xsoft.t_adm_AbonoVencimientosProgramados ADD COLUMN Fecha_Veraz DATE NULL;
INSERT INTO xsoft.t_adm_TipoAbono VALUES(1,0);
CREATE TABLE xsoft.t_adm_Pago(ID_Pago INT PRIMARY KEY,ID_Empresa INT,Fecha DATETIME,activo INT,
 Cantidad DECIMAL(15,2),ID_TipoPago INT,Es_Pago_Comercial INT);
ALTER TABLE xsoft.t_adm_CobrosEventos ADD COLUMN CreatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
 ADD COLUMN ID_Usuario INT NULL;
INSERT INTO xsoft.t_adm_CobrosEventos
 (FechaEvento,FechaDia,ID_Empresa,TipoEvento,EstadoNuevo,RequestHash,ProximoSeguimiento) VALUES
 (NOW(),CURDATE(),22,'LEGALES_PREAVISO','{"abonoId":10}','fixture-local:22','2027-10-23'),
 (NOW(),CURDATE(),22,'LEGALES_DERIVADO',NULL,'fixture-local:22:derivado:2027-10-23',NULL);
INSERT INTO xgestion2.t_sis_notificaciones
 (Empresa,Sucursal,ID_Empresa,ID_TipoNotificacion,ID_TipoUsuario,ID_Template,ID_EstadoNotificacion,
 Titulo,Cuerpo,Cuerpo_Texto,Destinatario,Referencia,Response,fecha_insert,Fecha_Ultimo_Intento) VALUES
 (22,1,22,1,4,4,2,'Fixture local','Comunicate con Cobros','Comunicate con Cobros','fixture@example.invalid',
 'cobros:mc:fixture:1','{"messageId":"local-only","cobrosAudit":{"sources":["fixture-sintetico"]}}',NOW(),NOW()),
 (22,1,22,2,4,4,2,'Fixture local','Comunicate con Cobros','Comunicate con Cobros','synthetic-local',
 'cobros:mc:fixture:2','{"status":"delivered","cobrosAudit":{"sources":["fixture-sintetico"]}}',NOW(),NOW()),
 (22,1,22,3,4,4,2,'Fixture local','Comunicate con Cobros','Comunicate con Cobros','synthetic-local',
 'cobros:mc:fixture:3','{"status":"delivered","cobrosAudit":{"sources":["fixture-sintetico"]}}',NOW(),NOW()),
 (22,1,22,2,4,4,2,'Fixture local','Comunicate con Cobros','Comunicate con Cobros','synthetic-local',
 'cobros:mc:fixture:4','{"status":"delivered","cobrosAudit":{"sources":["fixture-sintetico"]}}',NOW(),NOW()),
 (22,1,22,3,4,4,2,'Fixture local','Comunicate con Cobros','Comunicate con Cobros','synthetic-local',
 'cobros:mc:fixture:5','{"status":"delivered","cobrosAudit":{"sources":["fixture-sintetico"]}}',NOW(),NOW());
