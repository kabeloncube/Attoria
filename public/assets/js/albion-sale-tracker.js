(() => {
  const storageKey = 'attoria:albion-sale-tracker:v1';
  const iconButton = document.querySelector('.market-icon-link');
  if (!iconButton || document.getElementById('albion-sale-tracker')) return;

  iconButton.setAttribute('role', 'button');
  iconButton.setAttribute('tabindex', '0');
  iconButton.setAttribute('aria-label', 'Open sale tracker');
  iconButton.setAttribute('title', 'Sale tracker');

  document.body.insertAdjacentHTML('beforeend', `
    <aside class="sale-tracker" id="albion-sale-tracker" aria-label="Albion sale tracker">
      <section class="sale-tracker-panel" id="sale-tracker-panel" aria-labelledby="sale-tracker-title" hidden>
        <div class="sale-tracker-header">
          <div>
            <p class="sale-tracker-eyebrow">Albion market helper</p>
            <h2 id="sale-tracker-title">Sale tracker</h2>
            <p class="sale-tracker-total-label">Estimated received <strong id="sale-tracker-total">0 silver</strong></p>
            <div class="sale-tracker-summary">
              <span>Gross sales <strong id="sale-tracker-gross">0 silver</strong></span>
              <span>Market tax <strong id="sale-tracker-tax">0 silver</strong></span>
              <span>Setup fees <strong id="sale-tracker-setup-fee">0 silver</strong></span>
            </div>
          </div>
          <button type="button" class="sale-tracker-minimize" id="sale-tracker-minimize" aria-label="Minimize sale tracker">−</button>
        </div>
        <form class="sale-tracker-form" id="sale-tracker-form">
          <label>Item sold<input name="item" type="text" maxlength="80" placeholder="e.g. T6.1 Carrot Soup" required></label>
          <div class="sale-tracker-input-row">
            <label>Quantity<input name="quantity" type="number" min="1" step="1" value="1" required></label>
            <div class="sale-tracker-price-options">
              <label>Price per item<input name="price" type="number" min="1" step="1" placeholder="Silver" required></label>
              <div class="sale-tracker-options">
                <label><input name="sellOrder" type="checkbox"> Sell order</label>
                <label><input name="premium" type="checkbox"> Premium</label>
              </div>
              <p class="sale-tracker-price-preview" id="sale-tracker-price-preview" aria-live="polite" hidden></p>
            </div>
          </div>
          <button type="submit" class="sale-tracker-add">Add sale</button>
        </form>
        <p class="sale-tracker-feedback" id="sale-tracker-feedback" role="status" aria-live="polite"></p>
        <div class="sale-tracker-sales" id="sale-tracker-sales" aria-label="Recorded sales"></div>
        <footer class="sale-tracker-footer">
          <span>Estimated after market tax and setup fees</span>
          <button type="button" id="sale-tracker-clear">Clear all</button>
        </footer>
      </section>
      <button type="button" class="sale-tracker-launcher" id="sale-tracker-launcher" aria-controls="sale-tracker-panel" aria-expanded="false">
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M2 6.5h12v7H2zM1.5 6.5 3 2.5h10l1.5 4M5 13.5v-4h3v4M2 6.5c0 1 1 1.5 2 1.5s2-.5 2-1.5c0 1 1 1.5 2 1.5s2-.5 2-1.5c0 1 1 1.5 2 1.5s2-.5 2-1.5" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.2"/></svg>
        <span>Sales</span><strong id="sale-tracker-compact-total">0 silver</strong>
      </button>
    </aside>
  `);

  const tracker = document.getElementById('albion-sale-tracker');
  const panel = document.getElementById('sale-tracker-panel');
  const launcher = document.getElementById('sale-tracker-launcher');
  const form = document.getElementById('sale-tracker-form');
  const itemInput = form.querySelector('[name="item"]');
  const quantityInput = form.querySelector('[name="quantity"]');
  const priceInput = form.querySelector('[name="price"]');
  const sellOrderInput = form.querySelector('[name="sellOrder"]');
  const premiumInput = form.querySelector('[name="premium"]');
  const pricePreview = document.getElementById('sale-tracker-price-preview');
  const salesList = document.getElementById('sale-tracker-sales');
  const feedback = document.getElementById('sale-tracker-feedback');
  const formatSilver = amount => `${Math.round(amount).toLocaleString()} silver`;
  let entries = [];

  try {
    const savedEntries = JSON.parse(localStorage.getItem(storageKey) || '[]');
    if (Array.isArray(savedEntries)) {
      entries = savedEntries.filter(entry =>
        entry && typeof entry.id === 'string' &&
        typeof entry.item === 'string' &&
        Number.isSafeInteger(entry.quantity) && entry.quantity > 0 &&
        Number.isSafeInteger(entry.price) && entry.price > 0
      ).map(entry => ({
        ...entry,
        sellOrder: entry.sellOrder === true,
        premium: entry.premium === true,
      }));
    }
  } catch (error) {
    feedback.textContent = 'Saved sales could not be loaded in this browser.';
    console.warn('Could not load Albion sale tracker data.', error);
  }

  function marketTaxRate(entry) {
    return entry.premium ? 0.04 : 0.08;
  }

  function saleAmounts(entry) {
    const gross = entry.quantity * entry.price;
    const tax = Math.round(gross * marketTaxRate(entry));
    const setupFee = entry.sellOrder ? Math.round(gross * 0.025) : 0;
    return { gross, tax, setupFee, received: gross - tax - setupFee };
  }

  function updatePricePreview() {
    const quantity = Number(quantityInput.value);
    const price = Number(priceInput.value);
    const gross = quantity * price;
    if (!Number.isSafeInteger(quantity) || quantity < 1 ||
        !Number.isSafeInteger(price) || price < 1 || !Number.isSafeInteger(gross)) {
      pricePreview.hidden = true;
      return;
    }

    const entry = {
      quantity,
      price,
      sellOrder: sellOrderInput.checked,
      premium: premiumInput.checked,
    };
    const amounts = saleAmounts({ ...entry, sellOrder: false });
    const netPerItem = (amounts.received / quantity).toLocaleString(undefined, { maximumFractionDigits: 2 });
    const rate = marketTaxRate(entry) * 100;
    const setupFee = entry.sellOrder ? ' (+2.5% sell-order setup fee on Add sale)' : '';
    pricePreview.textContent = `${price.toLocaleString()} → ${netPerItem} silver/item after ${rate}% market tax${setupFee} · ${formatSilver(amounts.received)} total`;
    pricePreview.hidden = false;
  }

  function render() {
    const totals = entries.reduce((sum, entry) => {
      const amounts = saleAmounts(entry);
      sum.gross += amounts.gross;
      sum.tax += amounts.tax;
      sum.setupFee += amounts.setupFee;
      sum.received += amounts.received;
      return sum;
    }, { gross: 0, tax: 0, setupFee: 0, received: 0 });
    document.getElementById('sale-tracker-total').textContent = formatSilver(totals.received);
    document.getElementById('sale-tracker-gross').textContent = formatSilver(totals.gross);
    document.getElementById('sale-tracker-tax').textContent = formatSilver(totals.tax);
    document.getElementById('sale-tracker-setup-fee').textContent = formatSilver(totals.setupFee);
    document.getElementById('sale-tracker-compact-total').textContent = formatSilver(totals.received);
    salesList.replaceChildren();

    if (!entries.length) {
      const empty = document.createElement('p');
      empty.className = 'sale-tracker-empty';
      empty.textContent = 'Add each sale to keep a running total.';
      salesList.append(empty);
      return;
    }

    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = 'sale-tracker-entry';
      const details = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = entry.item;
      const amounts = saleAmounts(entry);
      const math = document.createElement('span');
      const marketTax = `${marketTaxRate(entry) * 100}% market tax (-${formatSilver(amounts.tax)})`;
      const setupFee = entry.sellOrder ? ` · 2.5% setup fee (-${formatSilver(amounts.setupFee)})` : '';
      math.textContent = `${entry.quantity.toLocaleString()} × ${entry.price.toLocaleString()} = ${formatSilver(amounts.gross)} gross · ${marketTax}${setupFee}`;
      details.append(name, math);

      const amount = document.createElement('strong');
      amount.className = 'sale-tracker-entry-total';
      amount.textContent = `${formatSilver(amounts.received)} received`;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'sale-tracker-remove';
      remove.textContent = '×';
      remove.setAttribute('aria-label', `Remove ${entry.item} sale`);
      remove.addEventListener('click', () => {
        entries = entries.filter(candidate => candidate.id !== entry.id);
        persist();
        render();
      });

      row.append(details, amount, remove);
      salesList.append(row);
    }
  }

  function persist() {
    try {
      localStorage.setItem(storageKey, JSON.stringify(entries));
      feedback.textContent = '';
    } catch (error) {
      feedback.textContent = 'Could not save sales in this browser; they may be lost when you leave.';
      console.error('Could not save Albion sale tracker data.', error);
    }
  }

  function setOpen(open) {
    panel.hidden = !open;
    launcher.hidden = open;
    launcher.setAttribute('aria-expanded', String(open));
    iconButton.setAttribute('aria-expanded', String(open));
    tracker.classList.toggle('is-open', open);
    if (open && !window.matchMedia('(max-width: 600px)').matches) itemInput.focus();
    else iconButton.focus();
  }

  iconButton.addEventListener('click', event => {
    event.preventDefault();
    setOpen(true);
  });
  iconButton.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      setOpen(true);
    }
  });
  launcher.addEventListener('click', () => setOpen(true));
  document.getElementById('sale-tracker-minimize').addEventListener('click', () => setOpen(false));
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !panel.hidden) setOpen(false);
  });
  priceInput.addEventListener('input', updatePricePreview);
  quantityInput.addEventListener('input', updatePricePreview);
  sellOrderInput.addEventListener('change', updatePricePreview);
  premiumInput.addEventListener('change', updatePricePreview);

  form.addEventListener('submit', event => {
    event.preventDefault();
    const item = itemInput.value.trim();
    const quantity = Number(quantityInput.value);
    const price = Number(priceInput.value);
    const saleTotal = quantity * price;
    if (!item || !Number.isSafeInteger(quantity) || quantity < 1 ||
        !Number.isSafeInteger(price) || price < 1 || !Number.isSafeInteger(saleTotal)) {
      feedback.textContent = 'Enter an item, a whole-number quantity, and a valid whole-number price.';
      return;
    }

    const sellOrder = sellOrderInput.checked;
    const premium = premiumInput.checked;
    const id = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    entries.push({ id, item, quantity, price, sellOrder, premium });
    persist();
    render();
    form.reset();
    quantityInput.value = '1';
    sellOrderInput.checked = sellOrder;
    premiumInput.checked = premium;
    updatePricePreview();
    if (!window.matchMedia('(max-width: 600px)').matches) itemInput.focus();
  });

  document.getElementById('sale-tracker-clear').addEventListener('click', () => {
    if (!entries.length || !window.confirm('Clear all recorded sales?')) return;
    entries = [];
    persist();
    render();
  });

  render();
})();
