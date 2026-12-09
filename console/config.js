// Where the Rudi API lives. Override for testing with: localStorage.setItem('rudiApi', 'http://localhost:4460')
window.RUDI_API = ['localhost', '127.0.0.1'].includes(location.hostname) ? 'http://localhost:4460' : 'https://rudi-api.167-233-26-153.sslip.io';
