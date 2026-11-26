/* Base dos quadros interativos do post de load balancers. Cada quadro é um
   <figure class="lblab" data-lab="..."> gerado pelo shortcode `lb`; os
   arquivos lb-*.js registram as funções em LB.labs e este arquivo liga cada
   caixa à sua função quando a página termina de carregar. */
(function () {
  'use strict';

  var LB = window.LB = { labs: {} };

  LB.reduzido = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  LB.el = function (tag, attrs, filhos) {
    var e = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      var v = attrs[k];
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k === 'html') e.innerHTML = v;
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
    });
    (filhos || []).forEach(function (f) {
      if (f == null || f === false) return;
      e.appendChild(typeof f === 'string' || typeof f === 'number' ? document.createTextNode(String(f)) : f);
    });
    return e;
  };

  LB.svg = function (tag, attrs, filhos) {
    var e = document.createElementNS('http://www.w3.org/2000/svg', tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') e.textContent = attrs[k];
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] != null) e.setAttribute(k, attrs[k]);
    });
    (filhos || []).forEach(function (f) { if (f) e.appendChild(f); });
    return e;
  };

  var fmtInt = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 });
  var fmt1 = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
  var fmt2 = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 2 });
  LB.n = function (v, casas) {
    if (!isFinite(v)) return '∞';
    return (casas === 2 ? fmt2 : casas === 1 ? fmt1 : fmtInt).format(v);
  };

  // 1536 -> "1,5 KiB"; usa potências de 1024
  LB.bytes = function (v) {
    var u = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
    var i = 0;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return LB.n(v, v < 10 && i > 0 ? 1 : 0) + ' ' + u[i];
  };

  LB.ms = function (v) {
    if (v >= 10000) return LB.n(v / 1000, 1) + ' s';
    return LB.n(v) + ' ms';
  };

  LB.pct = function (v, casas) { return LB.n(v * 100, casas == null ? 0 : casas) + '%'; };

  LB.campo = function (rotulo, controle, extra) {
    return LB.el('label', { class: 'lblab-campo' + (extra ? ' ' + extra : '') }, [LB.el('span', { text: rotulo }), controle]);
  };

  // Controle deslizante com o valor escrito ao lado do rótulo.
  // opcoes: {min, max, passo, valor, rotulo, mostra(v) -> texto, aoMudar(v)}
  LB.faixa = function (o) {
    var saida = LB.el('output', { text: (o.mostra || String)(o.valor) });
    var input = LB.el('input', { type: 'range', min: o.min, max: o.max, step: o.passo || 1, value: o.valor, 'aria-label': o.rotulo });
    input.addEventListener('input', function () {
      var v = Number(input.value);
      saida.textContent = (o.mostra || String)(v);
      if (o.aoMudar) o.aoMudar(v);
    });
    var caixa = LB.el('label', { class: 'lblab-campo' }, [
      LB.el('span', { class: 'rotulo' }, [LB.el('span', { text: o.rotulo }), saida]),
      input
    ]);
    caixa.input = input;
    caixa.define = function (v) { input.value = v; saida.textContent = (o.mostra || String)(Number(input.value)); };
    return caixa;
  };

  LB.escolha = function (opcoes, atual, aoMudar) {
    var s = LB.el('select', {}, opcoes.map(function (o) {
      return LB.el('option', { value: o[0], text: o[1], selected: o[0] === atual });
    }));
    if (aoMudar) s.addEventListener('change', function () { aoMudar(s.value); });
    return s;
  };

  LB.check = function (rotulo, marcado, aoMudar) {
    var c = LB.el('input', { type: 'checkbox', checked: !!marcado });
    c.addEventListener('change', function () { aoMudar(c.checked); });
    var l = LB.el('label', { class: 'lblab-check' }, [c, rotulo]);
    l.input = c;
    return l;
  };

  LB.botao = function (texto, acao, classe) {
    return LB.el('button', { type: 'button', class: classe || '', text: texto, onclick: acao });
  };

  // Grupo de botões que funciona como abas: um só fica pressionado.
  LB.abas = function (opcoes, atual, aoMudar) {
    var caixa = LB.el('div', { class: 'lblab-abas', role: 'group' });
    var botoes = opcoes.map(function (o) {
      var b = LB.el('button', { type: 'button', text: o[1], 'aria-pressed': String(o[0] === atual) });
      b.addEventListener('click', function () {
        botoes.forEach(function (x) { x.setAttribute('aria-pressed', String(x === b)); });
        aoMudar(o[0]);
      });
      caixa.appendChild(b);
      return b;
    });
    return caixa;
  };

  // Caixa de número grande. Devolve {raiz, define(valor, classe)}.
  LB.metrica = function (rotulo) {
    var b = LB.el('b', { text: '–' });
    var raiz = LB.el('div', { class: 'lblab-metrica' }, [LB.el('span', { text: rotulo }), b]);
    return {
      raiz: raiz,
      define: function (v, classe) {
        b.textContent = v;
        raiz.className = 'lblab-metrica' + (classe ? ' ' + classe : '');
      }
    };
  };

  // Barra horizontal com rótulo e valor. Devolve {raiz, define(fração, texto, classe)}.
  LB.barra = function (rotulo) {
    var i = LB.el('i', { style: 'width:0%' });
    var b = LB.el('b', { text: '' });
    var nome = LB.el('span', { text: rotulo });
    var raiz = LB.el('div', { class: 'lblab-barra' }, [nome, LB.el('span', { class: 'trilho' }, [i]), b]);
    return {
      raiz: raiz,
      nome: nome,
      define: function (fracao, texto, classe) {
        i.style.width = Math.max(0, Math.min(1, fracao)) * 100 + '%';
        i.className = classe || '';
        b.textContent = texto;
      }
    };
  };

  LB.nota = function (texto) { return LB.el('p', { class: 'lblab-nota', html: texto }); };

  // Gerador pseudoaleatório com semente (mulberry32), para resultados que o
  // leitor consiga repetir.
  LB.rng = function (semente) {
    var a = semente >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  // FNV-1a de 32 bits: hash simples e bem distribuído para strings curtas.
  LB.fnv = function (s, semente) {
    var h = (semente == null ? 0x811c9dc5 : semente) >>> 0;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    // mistura final (murmur3 fmix32) para espalhar os bits altos
    h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b) >>> 0;
    h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35) >>> 0;
    h ^= h >>> 16;
    return h >>> 0;
  };

  // Chama cb(true/false) quando a caixa entra ou sai da tela, para animação
  // não gastar CPU fora de vista.
  LB.visivel = function (raiz, cb) {
    if (!('IntersectionObserver' in window)) { cb(true); return; }
    var io = new IntersectionObserver(function (entradas) {
      entradas.forEach(function (e) { cb(e.isIntersecting); });
    }, { threshold: 0.05 });
    io.observe(raiz);
  };

  // Laço de animação que só roda com a caixa visível e a aba em primeiro
  // plano. passo(dt em ms) é chamado a cada quadro.
  LB.laco = function (raiz, passo) {
    var ativo = false, visivel = false, ultimo = 0, id = 0, pausado = false;
    function quadro(t) {
      if (!ativo) return;
      var dt = ultimo ? Math.min(100, t - ultimo) : 16;
      ultimo = t;
      passo(dt);
      id = requestAnimationFrame(quadro);
    }
    function avalia() {
      var deve = visivel && !pausado && !document.hidden;
      if (deve && !ativo) { ativo = true; ultimo = 0; id = requestAnimationFrame(quadro); }
      if (!deve && ativo) { ativo = false; cancelAnimationFrame(id); }
    }
    LB.visivel(raiz, function (v) { visivel = v; avalia(); });
    document.addEventListener('visibilitychange', avalia);
    return {
      pausa: function (p) { pausado = p; avalia(); },
      pausado: function () { return pausado; }
    };
  };

  function liga() {
    Array.prototype.forEach.call(document.querySelectorAll('.lblab[data-lab]'), function (caixa) {
      var lab = LB.labs[caixa.dataset.lab];
      if (!lab || caixa.dataset.pronto) return;
      caixa.dataset.pronto = '1';
      var corpo = caixa.querySelector('.lblab-corpo');
      corpo.textContent = '';
      try {
        lab(corpo, caixa.dataset);
      } catch (e) {
        corpo.textContent = '';
        corpo.appendChild(LB.el('p', { class: 'lblab-erro', text: 'Este exemplo interativo não carregou neste navegador.' }));
        if (window.console) console.error(e);
      }
    });
  }

  if (document.readyState === 'complete') setTimeout(liga, 0);
  else document.addEventListener('DOMContentLoaded', liga);
})();
