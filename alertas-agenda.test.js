import test from "node:test";
import assert from "node:assert/strict";
import { extensoes, detectarAlertas, consultarAlertas } from "./alertas-agenda.js";
const dt = h => new Date("2027-01-16T"+h+":00-03:00");
const evento = (desc, extra={}) => ({id:"1",calId:"bv",summary:"1",description:desc,start:{dateTime:dt("11:00").toISOString()},end:{dateTime:dt("13:00").toISOString()},...extra});
const p = {calId:"bv",nome:"Cliente Novo",telefone:"11911112222",estudio:"1",inicio:dt("14:00"),fim:dt("16:00")};
const ext = {extrairNome:e=>e.description.split("\n")[0].split(" / ")[0],extrairTelefone:t=>t.match(/\d{11}/)?.[0],extrairEstudio:e=>e.summary,estudiosConflitantes:e=>e==="AB"?["A","B","AB"]:e==="A"||e==="B"?[e,"AB"]:[e]};
const anterior = evento("Cliente Antigo / 11999998888\nCliente pretende estender o horário até as 17h");
test("reconhece frase com hora final e formato intervalo",()=>{
 assert.equal(extensoes(anterior)[0].fim.getTime(),dt("17:00").getTime());
 const e = evento("Cliente\nPretende estender o horário: das 13h às 17h30");
 assert.equal(extensoes(e)[0].fim.getTime(),dt("17:30").getTime());
 assert.deepEqual(extensoes(evento("Cliente\nCliente pretende estender o horário")),[]);
 assert.deepEqual(extensoes(evento("Cliente\nPretende estender o horário até as 25h")),[]);
});
test("alerta interesse sem ocupar e respeita estúdio, limite, unidade, cancelamento e própria reserva",()=>{
 assert.match(detectarAlertas(p,[anterior],ext)[0],/NÃO bloqueado/);
 for (const [pedido,e] of [[{...p,inicio:dt("17:00"),fim:dt("19:00")},anterior],[{...p,estudio:"2"},anterior],[p,{...anterior,calId:"ac"}],[p,{...anterior,status:"cancelled"}],[{...p,ignorarId:"1"},anterior]]) assert.deepEqual(detectarAlertas(pedido,[e],ext),[]);
 assert.match(detectarAlertas({...p,calId:"ac",estudio:"AB"},[{...anterior,calId:"ac",summary:"A"}],ext)[0],/extensão/);
});
test("duplicidade provável apenas se horários se sobrepõem; outra data/horário legítimos",()=>{
 const mesmo = {...p,nome:"Cliente Antigo",telefone:"5511999998888",inicio:dt("12:00"),fim:dt("14:00")};
 assert.match(detectarAlertas(mesmo,[anterior],ext)[0],/duplicidade/);
 assert.deepEqual(detectarAlertas({...mesmo,inicio:dt("13:00"),fim:dt("15:00")},[anterior],ext),[]);
 assert.deepEqual(detectarAlertas({...mesmo,ignorarId:"1"},[anterior],ext),[]);
});
test("consulta o dia inteiro, paginação e outra unidade (sem chamadas reais)",async()=>{
 const calls=[];
 const calendar={events:{list:async q=>{calls.push(q);return {data:q.calendarId==="bv"&&!q.pageToken?{items:[anterior],nextPageToken:"next"}:{items:[]}}}}};
 assert.equal((await consultarAlertas(calendar,["ac","bv"],p,ext)).length,1);
 assert.equal(calls.length,3);
 assert.equal(calls[0].timeMin,dt("00:00").toISOString());
 assert.equal(calls[1].pageToken,"next");
});

import { encontrarExtensoesManuais } from "./alertas-agenda.js";
const nova = evento("Cliente Novo / 11911112222", {id:"2", start:{dateTime:dt("14:00").toISOString()},end:{dateTime:dt("16:00").toISOString()}});
const agora = new Date("2027-01-15T00:00:00-03:00");
test("agendamento manual e anotação manual posterior identificam o mesmo conflito",()=>{
 const a = encontrarExtensoesManuais([anterior,nova],new Set(["bv|2"]),ext,agora);
 const b = encontrarExtensoesManuais([anterior,nova],new Set(["bv|1"]),ext,agora);
 assert.equal(a.length,1);
 assert.equal(a[0].chave,b[0].chave);
 assert.match(a[0].msg,/16\/01\/2027/);
 assert.match(a[0].msg,/Cliente Novo/);
 assert.match(a[0].msg,/Cliente Antigo/);
 assert.deepEqual(encontrarExtensoesManuais([anterior,nova],new Set(["bv|3"]),ext,agora),[]);
});
test("ignora evento passado, cancelado, outro estúdio ou intervalo sem interseção",()=>{
 for (const n of [{...nova,status:"cancelled"},{...nova,summary:"2"},{...nova,calId:"ac"},{...nova,start:{dateTime:dt("17:00").toISOString()},end:{dateTime:dt("19:00").toISOString()}},{...nova,description:"Cliente Antigo / 11999998888"}]) {
   assert.deepEqual(encontrarExtensoesManuais([anterior,n],new Set([n.calId+"|2"]),ext,agora),[]);
 }
 assert.deepEqual(encontrarExtensoesManuais([anterior,nova],new Set(["bv|2"]),ext,new Date("2027-01-17T00:00:00-03:00")),[]);
});
test("mesma alteração de descrição irrelevante não muda chave; conflito remarcado gera chave distinta",()=>{
 const a = encontrarExtensoesManuais([anterior,nova],new Set(["bv|2"]),ext,agora)[0];
 const b = encontrarExtensoesManuais([anterior,{...nova,description:nova.description+"\npago R$80"}],new Set(["bv|2"]),ext,agora)[0];
 const c = encontrarExtensoesManuais([anterior,{...nova,end:{dateTime:dt("15:00").toISOString()}}],new Set(["bv|2"]),ext,agora)[0];
 assert.equal(a.chave,b.chave); assert.notEqual(a.chave,c.chave);
});
