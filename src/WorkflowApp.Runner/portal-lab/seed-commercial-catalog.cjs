'use strict';
const fs=require('node:fs'),assert=require('node:assert/strict');
// Purely synthetic baseline of the existing seven-table catalog contract. DDL is
// taken unchanged from the known rowsCopied=0 package; no commercial rows imported.
module.exports=async(query,packageRoot,repoRoot)=>{
 const catalog=JSON.parse(fs.readFileSync(packageRoot+'/assets/estructura-sin-datos.json','utf8'));assert.equal(catalog.rowsCopied,0);
 const names=['t_web_PlanPrecioXGestion','t_web_PlanFuncionCategoriaXGestion','t_web_PlanFuncionXGestion','t_web_PlanLimiteXGestion',
  't_web_PlanPrecioFuncionXGestion','t_adm_PlanPuestoV3Precio','t_adm_PlanPuestoV3PrecioAudit','t_adm_TipoAbono'];
 await query('CREATE DATABASE xsoft CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
 for(const name of names){const table=catalog.tables.find(x=>x.schema==='xsoft'&&x.name===name);assert(table);await query('USE xsoft;\n'+table.ddl);}
 for(const [id,code] of [[1,'inicio'],[2,'crecimiento'],[3,'a_medida'],[4,'micropyme']])
  await query("INSERT INTO xsoft.t_web_PlanPrecioXGestion(ID_PlanPrecio,Idioma,Segmento,Clave,Nombre,Descripcion,Beneficios) VALUES(?,'es','comercio',?,?,?,?)",[id,code,code,'Fixture local','Fixture local']);
 await query("INSERT INTO xsoft.t_web_PlanFuncionCategoriaXGestion(ID_Categoria,Idioma,Segmento,Clave,Titulo) VALUES(1,'es','comercio','fixture','Fixture local')");
 const source=fs.readFileSync(repoRoot+'/scripts/configurar-planes-comerciales.php','utf8');
 const basic=/\$basic=array\(([^;]+)\);/.exec(source);assert(basic);const keys=[...basic[1].matchAll(/'([a-z_]+)'/g)].map(x=>x[1]);assert.equal(keys.length,23);
 for(const key of keys)await query('INSERT INTO xsoft.t_web_PlanFuncionXGestion(ID_Categoria,Clave,Titulo) VALUES(1,?,?)',[key,'Fixture '+key]);
 for(const [key,max,tolerance,period] of [['sucursales_activas',1,0,'instantaneo'],['computadoras_activas',1,0,'instantaneo'],['usuarios_activos',2,0,'instantaneo'],['productos_activos',500,0,'instantaneo'],['clientes_activos',500,0,'instantaneo'],['ventas_mensuales',1000,200,'mensual'],['integraciones_activas',0,0,'instantaneo']])
  await query("INSERT INTO xsoft.t_web_PlanLimiteXGestion(ID_PlanPrecio,Clave,Valor_Maximo,Tolerancia,Periodo,Modo,Agregacion,Activo) VALUES(4,?,?,?,?,'shadow',?,1)",[key,max,tolerance,period,key==='computadoras_activas'?'OBSERVED':'SUM']);
 // Aggregation contract: docs/sql/20261016_25249_catalogo_licencia_computadora.sql:9.
};
