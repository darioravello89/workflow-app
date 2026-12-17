-- Crea almacenamiento técnico vacío. El aprovisionamiento de la empresa y los puestos es independiente.
CREATE TABLE IF NOT EXISTS sync_v2_recepcion_contador (
    Empresa INT NOT NULL,
    UltimaSecuencia BIGINT UNSIGNED NOT NULL DEFAULT 0,
    PRIMARY KEY (Empresa)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS sync_v2_recepcion_cambio (
    Empresa INT NOT NULL,
    Secuencia BIGINT UNSIGNED NOT NULL,
    Entidad ENUM('compra', 'movimientos_articulos') NOT NULL,
    Sucursal INT NOT NULL,
    Computadora INT NOT NULL,
    RegistroId INT NOT NULL,
    ID_ComputadoraModifica INT NOT NULL,
    PRIMARY KEY (Empresa, Secuencia),
    KEY idx_recepcion_entidad_secuencia (Empresa, Entidad, Secuencia)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS sync_v2_recepcion_cursor (
    Empresa INT NOT NULL,
    Sucursal INT NOT NULL,
    Computadora INT NOT NULL,
    Entidad ENUM('compra', 'movimientos_articulos') NOT NULL,
    Confirmada BIGINT UNSIGNED NOT NULL,
    TokenPendiente CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
    PendienteHasta BIGINT UNSIGNED NULL,
    CantidadPendiente BIGINT UNSIGNED NULL,
    UltimaPendiente BIGINT UNSIGNED NULL,
    TokenConfirmado CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
    PRIMARY KEY (Empresa, Sucursal, Computadora, Entidad)
) ENGINE=InnoDB;
