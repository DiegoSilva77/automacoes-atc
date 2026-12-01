// ==UserScript==
// @name         Salesforce – Buscar CEP (endereço da obra)
// @namespace    sf-buscar-cep
// @version      1.1
// @updateURL    https://raw.githubusercontent.com/DiegoSilva77/automacoes-atc/main/salesforce-cep.user.js
// @downloadURL  https://raw.githubusercontent.com/DiegoSilva77/automacoes-atc/main/salesforce-cep.user.js
// @description  Alt+Q: com o formulário do caso em edição, busca o CEP e preenche Endereço da Obra, Número, Bairro, Cidade e UF, sem precisar do Flow Consulta CEP.
// @match        https://ambartech.lightning.force.com/*
// @grant        GM_xmlhttpRequest
// @connect      viacep.com.br
// @connect      brasilapi.com.br
// @sandbox      JavaScript
// @run-at       document-idle
// ==/UserScript==
//
// Por que é um script separado: o Salesforce não deixa a página consultar sites de fora (como o ViaCEP).
// O Tampermonkey faz essa consulta por ele (GM_xmlhttpRequest), e essa permissão fica só neste script.

(function () {
  'use strict';

  // ===================== CONFIGURAÇÃO =====================
  // Atalho: Alt+Q (mão esquerda). Alt+C não dá: no Edge é um atalho do próprio navegador.
  const ATALHO_CEP = { alt: true, ctrl: false, shift: false, tecla: 'KeyQ', rotulo: 'Alt+Q' };

  // Nomes dos campos exatamente como aparecem no formulário do caso.
  const CAMPOS = {
    endereco: 'Endereço da Obra',
    numero: 'Número',
    bairro: 'Bairro',
    cidade: 'Cidade',
    uf: 'UF',
    cep: 'CEP',
  };

  // Se o Endereço da Obra já vier com número (ex.: "Av. José Gothard, 75 - Medeiros"), aproveita o 75.
  const APROVEITAR_NUMERO = true;
  // ========================================================

  const norm = (s) =>
    (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const visivel = (el) => !!el && el.isConnected && el.getClientRects().length > 0;
  const subir = (e) => e.parentElement || (e.parentNode && e.parentNode.host) || null;

  async function esperar(fn, timeout = 4000, intervalo = 50) {
    const fim = Date.now() + timeout;
    for (;;) {
      let r = null;
      try { r = fn(); } catch (e) { /* o Salesforce às vezes bloqueia um comando; tenta de novo */ }
      if (r) return r;
      if (Date.now() > fim) return null;
      await sleep(intervalo);
    }
  }

  // O Salesforce esconde os campos dentro de "shadow DOM"; esta busca entra em todos eles.
  function deepAll(seletor, raiz = document) {
    const achados = [];
    const pilha = [raiz];
    while (pilha.length) {
      const r = pilha.pop();
      r.querySelectorAll(seletor).forEach((e) => achados.push(e));
      r.querySelectorAll('*').forEach((e) => { if (e.shadowRoot) pilha.push(e.shadowRoot); });
    }
    return achados;
  }

  // Como deepAll, mas a partir de um elemento: inclui ele mesmo, o shadow dele e o conteúdo dos <slot>.
  function deepAllIncluindo(el, seletor, vistos = new Set()) {
    if (vistos.has(el)) return [];
    vistos.add(el);
    let achados = el.matches && el.matches(seletor) ? [el] : [];
    for (const r of [el, el.shadowRoot].filter(Boolean)) {
      achados = achados.concat(deepAll(seletor, r));
      for (const slot of deepAll('slot', r)) {
        const enc = slot.assignedElements ? slot.assignedElements({ flatten: true }) : [];
        for (const e of enc) achados = achados.concat(deepAllIncluindo(e, seletor, vistos));
      }
    }
    return [...new Set(achados)];
  }

  function textoProfundo(no) {
    const partes = [];
    const visitar = (n) => {
      if (n.nodeType === 3) { partes.push(n.nodeValue); return; }
      if (n.nodeType !== 1 && n.nodeType !== 11) return;
      if (n.shadowRoot) n.shadowRoot.childNodes.forEach(visitar);
      const enc = n.tagName === 'SLOT' && n.assignedNodes ? n.assignedNodes({ flatten: true }) : [];
      (enc.length ? enc : n.childNodes).forEach(visitar);
    };
    visitar(no);
    return partes.join(' ').replace(/\s+/g, ' ').trim();
  }

  // Simula o clique do mouse. Sem o parâmetro "view": com a permissão de consulta externa, o Tampermonkey
  // roda o script num ambiente "embrulhado" e o navegador recusa esse parâmetro (erro da versão 1.0).
  function clicar(el) {
    let ok = true;
    for (const tipo of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      try {
        const Ev = tipo.startsWith('pointer') && typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
        el.dispatchEvent(new Ev(tipo, { bubbles: true, composed: true, cancelable: true }));
      } catch (e) { ok = false; }
    }
    if (!ok) el.click(); // plano B: clique simples
  }

  // ---------- Localizar os campos do formulário do caso ----------
  // O Flow Consulta CEP tem campos com os mesmos nomes (Número, Bairro…): eles são ignorados.
  const foraDoFlow = (el) => {
    for (let e = el; e; e = subir(e)) {
      if (/^FLOWRUNTIME/i.test(e.tagName || '') || /flowruntime/i.test((e.getAttribute && e.getAttribute('class')) || '')) return false;
    }
    return true;
  };
  const SELETOR_ENTRADA = 'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), textarea, button[role="combobox"]';
  const rotuloLimpo = (el) => norm(textoProfundo(el)).replace(/\*/g, '').trim();
  const ehEditavel = (el) => el.tagName === 'BUTTON' || (!el.readOnly && !el.disabled);

  // Acha o campo (caixa de texto ou lista) pelo nome que aparece na tela.
  function acharCampo(nome) {
    const alvo = norm(nome);
    // 1) pelo nome acessível do próprio campo
    const porAria = deepAll(SELETOR_ENTRADA)
      .filter((e) => visivel(e) && norm(e.getAttribute('aria-label')) === alvo && foraDoFlow(e) && ehEditavel(e));
    if (porAria.length) return porAria[0];
    // 2) pelo rótulo (<label>) que fica ao lado
    const rotulos = deepAll('label, legend, .slds-form-element__label')
      .filter((l) => visivel(l) && rotuloLimpo(l) === alvo && foraDoFlow(l));
    for (const l of rotulos) {
      const id = l.getAttribute('for');
      if (id) {
        try {
          const alvoId = [...l.getRootNode().querySelectorAll('[id]')].find((e) => e.getAttribute('id') === id);
          if (alvoId && alvoId.matches(SELETOR_ENTRADA) && visivel(alvoId) && ehEditavel(alvoId)) return alvoId;
        } catch (e) { /* segue para o plano B */ }
      }
      let el = subir(l);
      for (let i = 0; i < 5 && el; i++, el = subir(el)) {
        const entradas = deepAllIncluindo(el, SELETOR_ENTRADA).filter((e) => visivel(e) && ehEditavel(e));
        if (entradas.length === 1) return entradas[0];
        if (entradas.length > 1) break;
      }
    }
    return null;
  }

  const formularioEmEdicao = () => acharCampo(CAMPOS.cep);

  async function entrarEmEdicao() {
    if (formularioEmEdicao()) return true;
    const alvos = [CAMPOS.cep, CAMPOS.endereco, CAMPOS.uf].map((n) => norm('Editar ' + n));
    const lapis = deepAll('button').find((b) => visivel(b) && foraDoFlow(b) &&
      alvos.includes(norm(b.getAttribute('title') || b.getAttribute('aria-label') || textoProfundo(b))));
    if (!lapis) return false;
    lapis.click();
    return !!(await esperar(formularioEmEdicao, 6000, 100));
  }

  // ---------- Preencher ----------
  function preencherTexto(el, valor) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    el.focus();
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, valor);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: valor, inputType: 'insertText' }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true, composed: true }));
    el.dispatchEvent(new FocusEvent('blur'));
  }

  const ESTADOS = {
    AC: 'Acre', AL: 'Alagoas', AP: 'Amapá', AM: 'Amazonas', BA: 'Bahia', CE: 'Ceará', DF: 'Distrito Federal',
    ES: 'Espírito Santo', GO: 'Goiás', MA: 'Maranhão', MT: 'Mato Grosso', MS: 'Mato Grosso do Sul', MG: 'Minas Gerais',
    PA: 'Pará', PB: 'Paraíba', PR: 'Paraná', PE: 'Pernambuco', PI: 'Piauí', RJ: 'Rio de Janeiro', RN: 'Rio Grande do Norte',
    RS: 'Rio Grande do Sul', RO: 'Rondônia', RR: 'Roraima', SC: 'Santa Catarina', SP: 'São Paulo', SE: 'Sergipe', TO: 'Tocantins',
  };

  function dropdownDe(campo) {
    const raiz = campo.getRootNode();
    const id = campo.getAttribute('aria-controls');
    if (id) {
      try {
        const drop = [...raiz.querySelectorAll('[id]')].find((e) => e.getAttribute('id') === id);
        if (drop) return drop;
      } catch (e) { /* segue com a raiz inteira */ }
    }
    return raiz;
  }

  // Lista UF: aceita a opção "SP" ou "São Paulo", o que existir na lista.
  async function escolherUf(campo, uf) {
    const aceitos = [norm(uf), norm(ESTADOS[uf] || '')].filter(Boolean);
    const valorDe = (c) => [c.getAttribute('data-value'), c.textContent].map(norm);
    if (valorDe(campo).some((v) => aceitos.includes(v))) return true;
    for (let tentativa = 0; tentativa < 2; tentativa++) {
      campo.click();
      const opcao = await esperar(() => deepAll('[role="option"]', dropdownDe(campo)).find((o) => {
        const nomes = [o.getAttribute('data-value'), textoProfundo(o)]
          .concat(deepAll('[title]', o.shadowRoot || o).map((t) => t.getAttribute('title')));
        return nomes.map(norm).some((v) => aceitos.includes(v));
      }), 3000);
      if (opcao) {
        if (opcao.scrollIntoView) opcao.scrollIntoView({ block: 'nearest' });
        clicar(opcao);
        if (await esperar(() => valorDe(campo).some((v) => aceitos.includes(v)), 1500)) return true;
      } else if (campo.getAttribute('aria-expanded') === 'true') {
        campo.click(); // fecha a lista
      }
      await sleep(300);
    }
    return false;
  }

  // Número que já vinha escrito no endereço antigo: "Av. José Gothard, 75 - Medeiros" → "75".
  function numeroDoEndereco(endereco) {
    const m = (endereco || '').match(/(?:,|\bn[º°o.]?|\bnúmero)\s*(\d{1,6}[A-Za-z]?)\b/i);
    return m ? m[1] : '';
  }

  // ---------- Consulta do CEP ----------
  function pedirJson(url) {
    return new Promise((ok, falha) => {
      if (typeof GM_xmlhttpRequest !== 'function') { falha(new Error('sem permissão de consulta (instale pelo Tampermonkey)')); return; }
      GM_xmlhttpRequest({
        method: 'GET', url, timeout: 8000, headers: { Accept: 'application/json' },
        onload: (r) => {
          if (r.status === 404 || r.status === 400) { ok({ naoEncontrado: true }); return; }
          if (r.status < 200 || r.status >= 300) { falha(new Error('resposta ' + r.status)); return; }
          try { ok(JSON.parse(r.responseText)); } catch (e) { falha(e); }
        },
        onerror: () => falha(new Error('sem conexão')),
        ontimeout: () => falha(new Error('tempo esgotado')),
      });
    });
  }

  // Devolve { logradouro, bairro, cidade, uf }, null se o CEP não existe, ou lança erro se não deu para consultar.
  async function consultarCep(cep) {
    let erro = null;
    let naoExiste = false;
    try {
      const v = await pedirJson(`https://viacep.com.br/ws/${cep}/json/`);
      if (v && v.localidade && !v.erro) return { logradouro: v.logradouro || '', bairro: v.bairro || '', cidade: v.localidade, uf: v.uf };
      naoExiste = true;
    } catch (e) { erro = e; }
    try { // reserva: BrasilAPI
      const b = await pedirJson(`https://brasilapi.com.br/api/cep/v1/${cep}`);
      if (b && b.city) return { logradouro: b.street || '', bairro: b.neighborhood || '', cidade: b.city, uf: b.state };
      return null;
    } catch (e) {
      if (naoExiste) return null;
      throw erro || e;
    }
  }

  // ---------- Janela para digitar o CEP (quando o formulário não tem um CEP válido) ----------
  function perguntarCep(atual) {
    return new Promise((resolver) => {
      const fundo = document.createElement('div');
      fundo.id = 'sf-cep-pergunta';
      Object.assign(fundo.style, {
        position: 'fixed', inset: '0', background: 'rgba(0,0,0,.35)', zIndex: 2147483647,
        display: 'flex', alignItems: 'center', justifyContent: 'center', font: '14px/1.4 system-ui, sans-serif',
      });
      const caixa = document.createElement('div');
      Object.assign(caixa.style, {
        background: '#fff', borderRadius: '10px', padding: '20px 22px', width: 'min(340px, calc(100vw - 32px))',
        boxShadow: '0 10px 40px rgba(0,0,0,.3)', color: '#181818',
      });
      caixa.innerHTML = '<div style="font-weight:700;font-size:15px;margin-bottom:6px">Qual é o CEP da obra?</div>' +
        '<div style="color:#555;font-size:13px;margin-bottom:12px">O campo CEP do formulário está vazio ou incompleto.</div>';
      const campo = document.createElement('input');
      campo.type = 'text';
      campo.inputMode = 'numeric';
      campo.placeholder = '00000-000';
      campo.value = atual || '';
      Object.assign(campo.style, { width: '100%', padding: '8px', fontSize: '15px', borderRadius: '6px', border: '1px solid #c9c9c9', boxSizing: 'border-box' });
      const botoes = document.createElement('div');
      Object.assign(botoes.style, { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '14px' });
      const mk = (rotulo, primario) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = rotulo;
        Object.assign(b.style, {
          padding: '8px 14px', borderRadius: '6px', cursor: 'pointer', font: '600 13px system-ui, sans-serif',
          border: primario ? 'none' : '1px solid #c9c9c9', background: primario ? '#1a73e8' : '#fff', color: primario ? '#fff' : '#181818',
        });
        return b;
      };
      const cancelar = mk('Cancelar', false);
      const buscar = mk('Buscar', true);
      const fechar = (v) => { fundo.remove(); resolver(v); };
      const confirmar = () => {
        const d = campo.value.replace(/\D/g, '');
        if (d.length !== 8) { campo.style.borderColor = '#c23934'; campo.focus(); return; }
        fechar(d);
      };
      cancelar.addEventListener('click', () => fechar(''));
      buscar.addEventListener('click', confirmar);
      campo.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') confirmar();
        if (e.key === 'Escape') fechar('');
      });
      botoes.append(cancelar, buscar);
      caixa.append(campo, botoes);
      fundo.appendChild(caixa);
      document.body.appendChild(fundo);
      campo.focus();
      campo.select();
    });
  }

  // ---------- Aviso ----------
  function fecharAviso() {
    const box = document.getElementById('sf-cep-toast');
    if (box) { clearTimeout(box._t); box.remove(); }
  }

  function mostrarAviso(texto, problema) {
    fecharAviso();
    const box = document.createElement('div');
    box.id = 'sf-cep-toast';
    box.title = 'Clique para fechar';
    Object.assign(box.style, {
      position: 'fixed', right: '76px', bottom: '56px', zIndex: 2147483647, maxWidth: '440px',
      background: problema ? '#7a1f1f' : '#1f5f3a', color: '#fff', padding: '12px 38px 12px 14px',
      borderRadius: '8px', font: '13px/1.4 system-ui, sans-serif', boxShadow: '0 4px 16px rgba(0,0,0,.3)',
      whiteSpace: 'pre-wrap', cursor: 'pointer',
    });
    const msg = document.createElement('div');
    msg.textContent = texto;
    const x = document.createElement('button');
    x.type = 'button';
    x.textContent = '✕';
    x.setAttribute('aria-label', 'Fechar aviso');
    Object.assign(x.style, {
      position: 'absolute', top: '6px', right: '6px', width: '26px', height: '26px', borderRadius: '50%',
      border: 'none', background: 'rgba(255,255,255,.18)', color: '#fff', font: '700 13px system-ui, sans-serif',
      cursor: 'pointer', lineHeight: '26px', padding: '0',
    });
    box.addEventListener('click', fecharAviso);
    box.append(msg, x);
    document.body.appendChild(box);
    box._t = setTimeout(fecharAviso, problema ? 20000 : 8000);
  }

  // ---------- Ação do atalho ----------
  const formatarCep = (d) => d.slice(0, 5) + '-' + d.slice(5);
  let rodando = false;

  async function buscarCep() {
    if (rodando) return;
    rodando = true;
    try {
      if (!(await entrarEmEdicao())) {
        mostrarAviso('Não encontrei os campos de endereço (CEP, UF…) neste caso.\n' +
          'Eles aparecem no formulário quando a Categoria pede endereço (ex.: Incidente).', true);
        return;
      }
      const campoCep = acharCampo(CAMPOS.cep);
      const campoEnd = acharCampo(CAMPOS.endereco);
      const campoNum = acharCampo(CAMPOS.numero);

      // 1) CEP: o que está no formulário; se não tiver 8 números, pergunta
      let cep = (campoCep.value || '').replace(/\D/g, '');
      const cepDoFormulario = cep.length === 8;
      if (!cepDoFormulario) {
        cep = await perguntarCep(campoCep.value);
        if (!cep) return;
      }

      mostrarAviso(`Buscando o CEP ${formatarCep(cep)}…`, false);
      let end;
      try {
        end = await consultarCep(cep);
      } catch (e) {
        mostrarAviso(`Não consegui consultar o CEP agora (${e.message}). Nada foi alterado.\nTente de novo em instantes.`, true);
        return;
      }
      if (!end) { mostrarAviso(`O CEP ${formatarCep(cep)} não foi encontrado. Nada foi alterado.\nConfira se o CEP está certo.`, true); return; }

      // 2) Número: aproveita o do endereço antigo, só se o CEP é o mesmo que veio no formulário
      const enderecoAntigo = campoEnd ? campoEnd.value : '';
      const numeroJaPreenchido = campoNum ? campoNum.value.trim() : '';
      let numeroAproveitado = '';
      if (APROVEITAR_NUMERO && cepDoFormulario && campoNum && !campoNum.value.trim()) {
        numeroAproveitado = numeroDoEndereco(enderecoAntigo);
      }

      // 3) Preenche
      const avisos = [];
      if (campoEnd) {
        if (end.logradouro) preencherTexto(campoEnd, end.logradouro);
        else avisos.push('CEP geral da cidade (sem rua): o Endereço da Obra foi mantido, confira.');
      } else avisos.push(`Campo "${CAMPOS.endereco}" não encontrado.`);
      const bairro = acharCampo(CAMPOS.bairro);
      if (bairro && end.bairro) preencherTexto(bairro, end.bairro);
      else if (!bairro) avisos.push(`Campo "${CAMPOS.bairro}" não encontrado.`);
      const cidade = acharCampo(CAMPOS.cidade);
      if (cidade) preencherTexto(cidade, end.cidade); else avisos.push(`Campo "${CAMPOS.cidade}" não encontrado.`);
      preencherTexto(acharCampo(CAMPOS.cep) || campoCep, cep); // como o Flow grava: só números
      const campoUf = acharCampo(CAMPOS.uf);
      if (!campoUf) avisos.push(`Campo "${CAMPOS.uf}" não encontrado.`);
      else if (!(await escolherUf(campoUf, end.uf))) avisos.push(`Não consegui escolher "${end.uf}" na lista UF.`);
      const num = acharCampo(CAMPOS.numero);
      if (num && numeroAproveitado) preencherTexto(num, numeroAproveitado);

      // 4) Cursor no Número
      if (num) { num.focus(); if (num.select) num.select(); }

      const resumo = `${end.logradouro || '(sem rua)'}${end.bairro ? ', ' + end.bairro : ''} – ${end.cidade}/${end.uf}`;
      const linhaNumero = numeroAproveitado
        ? `Número ${numeroAproveitado} veio do endereço antigo ("${enderecoAntigo}"). Confira.`
        : numeroJaPreenchido ? `Número ${numeroJaPreenchido} mantido (já estava preenchido).` : 'Digite o Número.';
      mostrarAviso(`CEP ${formatarCep(cep)}: ${resumo}\n${linhaNumero}` +
        (avisos.length ? '\n\n• ' + avisos.join('\n• ') : '\nDepois é só clicar em Salvar.'), avisos.length > 0);
    } catch (e) {
      console.error('[SF CEP]', e);
      mostrarAviso('Erro ao buscar o CEP: ' + e, true);
    } finally {
      rodando = false;
    }
  }

  document.addEventListener('keydown', (e) => {
    const a = ATALHO_CEP;
    if (e.repeat || e.code !== a.tecla || e.altKey !== a.alt || e.ctrlKey !== a.ctrl || e.shiftKey !== a.shift) return;
    if (!/\/lightning\/r\//.test(location.pathname)) return;
    e.preventDefault();
    e.stopPropagation();
    buscarCep();
  }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') fecharAviso(); });

  window.sfBuscarCep = buscarCep; // uso pelo Console
})();
