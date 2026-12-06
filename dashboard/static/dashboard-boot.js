/* HBlink4-FreeRadioID – Start der Kopfzeile (war ein Inline-Skript; 1.29: CSP ohne 'unsafe-inline'). */
// N8 Kit: DE | EN next to Links and the login (the same switch in all N8schicht pages)
N8Kit.langSwitch(document.querySelector('header .hdr-right'), { before: document.getElementById('userArea') });
N8Kit.ticker({ src: '/api/n8/ticker' });   // 📰 N8 Kit 1.7: Schlagzeilen des N8-Portals unter der Kopfzeile (über diesen Server geholt)
