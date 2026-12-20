const crypto = require('crypto');
const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const fs = require('fs').promises;
const path = require('path');
const nodemailer = require('nodemailer');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const Together = require('together-ai');
const sanitizeHtml = require('sanitize-html');
const axios = require('axios');
const { v4: uuidv4 } = require('uuid');
require('dotenv').config({ path: path.join(__dirname, '.env') });

console.log('Loaded .env variables:', {
  SMTP_HOST: process.env.SMTP_HOST,
  SMTP_PORT: process.env.SMTP_PORT,
  SMTP_USER: process.env.SMTP_USER ? '[SET]' : '[UNSET]',
  SMTP_PASS: process.env.SMTP_PASS ? '[SET]' : '[UNSET]',
  ADMIN_EMAIL: process.env.ADMIN_EMAIL,
  TOGETHER_API_KEY: process.env.TOGETHER_API_KEY ? '[SET]' : '[UNSET]'
});

const app = express();
const server = http.createServer(app);
const io = socketIo(server, { pingTimeout: 60000, pingInterval: 25000 });

const requiredEnv = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'ADMIN_EMAIL', 'ADMIN_PASSWORD', 'TOGETHER_API_KEY'];
requiredEnv.forEach(key => {
  if (!process.env[key]) {
    console.error(`Missing environment variable: ${key}`);
    process.exit(1);
  }
});

const together = new Together({ apiKey: process.env.TOGETHER_API_KEY });

// New random login token each time the server starts
const adminToken = crypto.randomBytes(32).toString('hex');

const activeUsers = new Set();
const chatHistory = new Map();
const adminAssignments = new Map();
const aiResponseCache = new Map();
const humanRequestedUsers = new Set(); // New: Track users who requested human assistance
const HISTORY_FILE = path.join(__dirname, 'chat.json');
const FAQ_FILE = path.join(__dirname, 'faqs.json');
const KNOWLEDGE_BASE_FILE = path.join(__dirname, 'knowledge_base.json');
const WELCOME_MESSAGE_FILE = path.join(__dirname, 'welcome_message.json');
const CONFIG_FILE = path.join(__dirname, 'config.json');
const SOURCES_FILE = path.join(__dirname, 'faq_sources.json');

const upload = multer({
  dest: 'uploads/',
  fileFilter: (req, file, cb) => {
    if (file && file.mimetype === 'application/pdf') cb(null, true);
    else cb(null, false);
  },
  limits: { fileSize: 5 * 1024 * 1024 }
});

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: parseInt(process.env.SMTP_PORT),
  secure: false,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

transporter.verify((error) => {
  if (error) console.error('SMTP Verification Error:', error.message);
  else console.log('SMTP Server is ready');
});

async function loadChatHistoryFromFile() {
  try {
    const data = await fs.readFile(HISTORY_FILE, 'utf8');
    if (!data.trim()) {
      console.log('chat.json is empty, initializing with {}');
      await fs.writeFile(HISTORY_FILE, '{}');
      return;
    }
    const savedHistory = JSON.parse(data);
    for (const [userId, messages] of Object.entries(savedHistory)) {
      chatHistory.set(userId, messages);
    }
    console.log('Loaded chat history for users:', Array.from(chatHistory.keys()));
  } catch (error) {
    if (error.code === 'ENOENT' || error.message.includes('Unexpected end of JSON input')) {
      console.log('No valid chat history file found, creating new one');
      await fs.writeFile(HISTORY_FILE, '{}');
    } else {
      console.error('Error loading chat history:', error.message);
    }
  }
}

async function saveChatHistoryToFile(userId, messages) {
  try {
    let fileData = {};
    try {
      const data = await fs.readFile(HISTORY_FILE, 'utf8');
      if (data.trim()) fileData = JSON.parse(data);
    } catch (error) {
      console.log('No existing chat history file data, initializing');
    }
    fileData[userId] = messages;
    await fs.writeFile(HISTORY_FILE, JSON.stringify(fileData, null, 2));
    console.log(`Saved chat history for user ${userId}`);
  } catch (error) {
    console.error('Error saving chat history:', error.message);
  }
}

async function loadFAQs() {
  try {
    const data = await fs.readFile(FAQ_FILE, 'utf8');
    if (!data.trim()) {
      console.log('faqs.json is empty, initializing with []');
      await fs.writeFile(FAQ_FILE, '[]');
      return [];
    }
    const faqs = JSON.parse(data);
    console.log('Loaded FAQs:', faqs.length);
    return faqs;
  } catch (error) {
    if (error.code === 'ENOENT' || error.message.includes('Unexpected end of JSON input')) {
      console.log('No valid FAQs file found, creating new one');
      await fs.writeFile(FAQ_FILE, '[]');
      return [];
    }
    console.error('Error loading FAQs:', error.message);
    return [];
  }
}

async function saveFAQs(faqs) {
  try {
    await fs.writeFile(FAQ_FILE, JSON.stringify(faqs, null, 2));
    console.log('FAQs saved successfully');
    io.emit('faq_updated');
    await updateKnowledgeBase();
  } catch (error) {
    console.error('Error saving FAQs:', error.message);
  }
}

async function loadKnowledgeBase() {
  try {
    const data = await fs.readFile(KNOWLEDGE_BASE_FILE, 'utf8');
    if (!data.trim()) {
      console.log('knowledge_base.json is empty, initializing with {}');
      await fs.writeFile(KNOWLEDGE_BASE_FILE, '{}');
      return {};
    }
    const knowledge = JSON.parse(data);
    console.log('Loaded knowledge base');
    return knowledge;
  } catch (error) {
    if (error.code === 'ENOENT' || error.message.includes('Unexpected end of JSON input')) {
      console.log('No valid knowledge base file found, creating new one');
      await fs.writeFile(KNOWLEDGE_BASE_FILE, '{}');
      return {};
    }
    console.error('Error loading knowledge base:', error.message);
    return {};
  }
}

async function saveKnowledgeBase(knowledge) {
  try {
    await fs.writeFile(KNOWLEDGE_BASE_FILE, JSON.stringify(knowledge, null, 2));
    console.log('Knowledge base saved successfully');
  } catch (error) {
    console.error('Error saving knowledge base:', error.message);
  }
}

async function updateKnowledgeBase() {
  try {
    const faqs = await loadFAQs();
    const sources = await loadSources();
    let knowledge = await loadKnowledgeBase();
    let faqText = faqs.map(faq => `Q: ${faq.question}\nA: ${faq.answer}`).join('\n\n');
    let sourceText = sources.map(source => source.text).join('\n\n');
    knowledge.text = (faqText + '\n\n' + sourceText).trim();
    await saveKnowledgeBase(knowledge);
    console.log('Knowledge base updated with FAQs and sources');
  } catch (error) {
    console.error('Error updating knowledge base:', error.message);
  }
}

async function loadSources() {
  try {
    const data = await fs.readFile(SOURCES_FILE, 'utf8');
    if (!data.trim()) {
      console.log('faq_sources.json is empty, initializing with []');
      await fs.writeFile(SOURCES_FILE, '[]');
      return [];
    }
    const sources = JSON.parse(data);
    console.log('Loaded FAQ sources:', sources.length);
    return sources;
  } catch (error) {
    if (error.code === 'ENOENT' || error.message.includes('Unexpected end of JSON input')) {
      console.log('No valid FAQ sources file found, creating new one');
      await fs.writeFile(SOURCES_FILE, '[]');
      return [];
    }
    console.error('Error loading FAQ sources:', error.message);
    return [];
  }
}

async function saveSources(sources) {
  try {
    await fs.writeFile(SOURCES_FILE, JSON.stringify(sources, null, 2));
    console.log('FAQ sources saved successfully');
    io.emit('source_updated');
    await updateKnowledgeBase();
  } catch (error) {
    console.error('Error saving FAQ sources:', error.message);
  }
}

async function loadWelcomeMessage() {
  try {
    const data = await fs.readFile(WELCOME_MESSAGE_FILE, 'utf8');
    if (!data.trim()) {
      console.log('welcome_message.json is empty, initializing with default');
      const defaultMessage = { message: 'Welcome to your iOS & Web Assistant! Ask about our services, support, or anything else!' };
      await fs.writeFile(WELCOME_MESSAGE_FILE, JSON.stringify(defaultMessage, null, 2));
      return defaultMessage;
    }
    const message = JSON.parse(data);
    console.log('Loaded welcome message');
    return message;
  } catch (error) {
    if (error.code === 'ENOENT' || error.message.includes('Unexpected end of JSON input')) {
      console.log('No valid welcome message file found, creating new one');
      const defaultMessage = { message: 'Welcome to your iOS & Web Assistant! Ask about our services, support, or anything else!' };
      await fs.writeFile(WELCOME_MESSAGE_FILE, JSON.stringify(defaultMessage, null, 2));
      return defaultMessage;
    }
    console.error('Error loading welcome message:', error.message);
    return { message: 'Welcome to your iOS & Web Assistant! Ask about our services, support, or anything else!' };
  }
}

async function saveWelcomeMessage(message) {
  try {
    await fs.writeFile(WELCOME_MESSAGE_FILE, JSON.stringify({ message }, null, 2));
    console.log('Welcome message saved successfully');
    io.emit('welcome_message_updated');
  } catch (error) {
    console.error('Error saving welcome message:', error.message);
  }
}

async function loadConfig() {
  try {
    const data = await fs.readFile(CONFIG_FILE, 'utf8');
    if (!data.trim()) {
      console.log('config.json is empty, initializing with {}');
      await fs.writeFile(CONFIG_FILE, '{}');
      return {};
    }
    const config = JSON.parse(data);
    console.log('Loaded config');
    return config;
  } catch (error) {
    if (error.code === 'ENOENT' || error.message.includes('Unexpected end of JSON input')) {
      console.log('No valid config file found, creating new one');
      await fs.writeFile(CONFIG_FILE, '{}');
      return {};
    }
    console.error('Error loading config:', error.message);
    return {};
  }
}

async function saveConfig(config) {
  try {
    await fs.writeFile(CONFIG_FILE, JSON.stringify(config, null, 2));
    console.log('Config saved successfully');
  } catch (error) {
    console.error('Error saving config:', error.message);
  }
}

async function generateFAQsFromPDF(pdfPath, pdfName) {
  try {
    const dataBuffer = await fs.readFile(pdfPath);
    const data = await pdfParse(dataBuffer);
    let text = data.text.replace(/\s+/g, ' ').trim();
    const lines = text.split('.').filter(line => line.trim());
    const faqs = [];
    const prompt = `Extract question-answer pairs from the following text for FAQs. Identify questions (ending with '?') and their corresponding answers. Return up to 10 pairs in JSON format: { question: string, answer: string }[]\n\n${text}`;
    
    const response = await together.chat.completions.create({
      messages: [{ role: 'user', content: prompt }],
      model: 'deepseek-ai/DeepSeek-V3',
      max_tokens: 1000,
      temperature: 0.7
    });
    
    const aiResponse = response.choices[0].message.content.trim();
    try {
      const parsedFaqs = JSON.parse(aiResponse);
      if (Array.isArray(parsedFaqs)) {
        faqs.push(...parsedFaqs.slice(0, 10).map(faq => ({ id: uuidv4(), question: faq.question, answer: faq.answer })));
      }
    } catch (e) {
      console.error('Error parsing AI FAQ response:', e.message);
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim().endsWith('?')) {
          const question = lines[i].trim();
          const answer = (i + 1 < lines.length) ? lines[i + 1].trim() : 'No answer provided.';
          faqs.push({ id: uuidv4(), question, answer });
        }
      }
    }
    
    return { faqs: faqs.slice(0, 10), text, name: pdfName };
  } catch (error) {
    console.error('Error generating FAQs from PDF:', error.message);
    return { faqs: [], text: '', name: pdfName };
  }
}

async function generateFAQsFromURL(url) {
  try {
    const response = await axios.get(url, { timeout: 10000 });
    let text = sanitizeHtml(response.data, { allowedTags: [], allowedAttributes: {} });
    text = text.replace(/\s+/g, ' ').trim();
    const lines = text.split('.').filter(line => line.trim());
    const faqs = [];
    const prompt = `Extract question-answer pairs from the following text for FAQs. Identify questions (ending with '?') and their corresponding answers. Return up to 10 pairs in JSON format: { question: string, answer: string }[]\n\n${text}`;
    
    const aiResponse = await together.chat.completions.create({
      messages: [{ role: 'user', content: prompt }],
      model: 'deepseek-ai/DeepSeek-V3',
      max_tokens: 1000,
      temperature: 0.7
    });
    
    const aiResult = aiResponse.choices[0].message.content.trim();
    try {
      const parsedFaqs = JSON.parse(aiResult);
      if (Array.isArray(parsedFaqs)) {
        faqs.push(...parsedFaqs.slice(0, 10).map(faq => ({ id: uuidv4(), question: faq.question, answer: faq.answer })));
      }
    } catch (e) {
      console.error('Error parsing AI FAQ response:', e.message);
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim().endsWith('?')) {
          const question = lines[i].trim();
          const answer = (i + 1 < lines.length) ? lines[i + 1].trim() : 'No answer provided.';
          faqs.push({ id: uuidv4(), question, answer });
        }
      }
    }
    
    return { faqs: faqs.slice(0, 10), text, url };
  } catch (error) {
    console.error('Error generating FAQs from URL:', error.message);
    return { faqs: [], text: '', url };
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let lastApiCall = 0;
const RATE_LIMIT_MS = 1000;
async function getAIResponse(message, userId, isDetailed = false) {
  try {
    const cleanMessage = sanitizeHtml(message, { allowedTags: [], allowedAttributes: {} });
    const cacheKey = `${userId}:${cleanMessage}:${isDetailed}`;
    if (aiResponseCache.has(cacheKey)) {
      console.log('Returning cached AI response for:', cleanMessage);
      return aiResponseCache.get(cacheKey);
    }

    const knowledge = await loadKnowledgeBase();
    const context = knowledge.text || '';

    const now = Date.now();
    if (now - lastApiCall < RATE_LIMIT_MS) {
      await sleep(RATE_LIMIT_MS - (now - lastApiCall));
    }
    lastApiCall = now;

    const contents = [
      {
        role: 'system',
        content: `You are an assistant for an iOS and web services company. Provide accurate, concise, and professional answers using the following knowledge base:\n\n${context}`
      },
      {
        role: 'user',
        content: cleanMessage
      }
    ];

    console.log('Together AI Payload:', JSON.stringify(contents, null, 2));

    const response = await together.chat.completions.create({
      messages: contents,
      model: 'deepseek-ai/DeepSeek-V3',
      max_tokens: isDetailed ? 500 : 100,
      temperature: 0.7
    });

    const aiResponse = response.choices[0].message.content.trim();

    aiResponseCache.set(cacheKey, aiResponse);
    if (aiResponseCache.size > 100) {
      aiResponseCache.delete(aiResponseCache.keys().next().value);
    }

    console.log('AI response:', aiResponse);
    return aiResponse;
  } catch (error) {
    console.error('Error calling Together AI:', error.message, JSON.stringify(error, null, 2));
    return 'Sorry, I encountered an error. Please try again or contact support.';
  }
}

async function sendEmailNotification(type, data) {
  const config = await loadConfig();
  const adminEmail = config.adminEmail || process.env.ADMIN_EMAIL;
  const port = process.env.PORT || 3000;
  let mailOptions;
  switch (type) {
    case 'human_request':
      mailOptions = {
        from: process.env.SMTP_USER,
        to: adminEmail,
        subject: `New Human Assistance Request from ${data.userId}`,
        text: `User ${data.userId} has requested human assistance.\n\nAccess the admin dashboard: http://localhost:${port}/admin.html`,
        html: `<p>User <strong>${data.userId}</strong> has requested human assistance.</p><p><a href="http://localhost:${port}/admin.html">Access the admin dashboard</a></p>`,
      };
      break;
    case 'new_user':
      mailOptions = {
        from: process.env.SMTP_USER,
        to: adminEmail,
        subject: `New User Joined Chat: ${data.userId}`,
        text: `A new user (${data.userId}) has joined the chat.\n\nAccess the admin dashboard: http://localhost:${port}/admin.html`,
        html: `<p>A new user <strong>${data.userId}</strong> has joined the chat.</p><p><a href="http://localhost:${port}/admin.html">Access the admin dashboard</a></p>`,
      };
      break;
    case 'chat_ended':
      const formattedHistory = data.messages.map(msg => `[${msg.timestamp}] ${msg.sender}: ${msg.message}`).join('\n');
      mailOptions = {
        from: process.env.SMTP_USER,
        to: adminEmail,
        subject: `Chat History for User ${data.userId}`,
        text: `Chat session ended for user ${data.userId}.\n\nChat History:\n${formattedHistory}\n\nAccess the admin dashboard: http://localhost:${port}/admin.html`,
        html: `<p>Chat session ended for user <strong>${data.userId}</strong>.</p><h3>Chat History</h3><pre>${formattedHistory}</pre><p><a href="http://localhost:${port}/admin.html">Access the admin dashboard</a></p>`,
      };
      console.log(`Chat ended for ${data.userId}, sending history:`, formattedHistory);
      break;
    default:
      console.error('Invalid email type:', type);
      return;
  }

  try {
    console.log(`Sending ${type} email for user ${data.userId} to ${adminEmail}`);
    await transporter.sendMail(mailOptions);
    console.log(`Email sent to ${adminEmail} for ${type} (userId: ${data.userId})`);
  } catch (error) {
    console.error(`Error sending email for ${type}:`, error.message);
  }
}

const botReplies = [
  { keywords: ['hi', 'hello', 'hey'], response: 'Hello! How can I assist you with our iOS and web services today?' },
  { keywords: ['services', 'offer', 'what do you do'], response: 'We provide SEO, PPC advertising, social media management, content marketing, and email campaigns. Want to know more about any of these?' },
  { keywords: ['pricing', 'cost', 'price'], response: 'Our pricing depends on the service. SEO starts at $500/month, PPC is budget-based. Want a custom quote?' },
  { keywords: ['portfolio', 'work', 'projects'], response: 'Check out our portfolio at [yourwebsite.com/portfolio]. Interested in a case study?' },
  { keywords: ['contact', 'reach', 'talk'], response: 'Email us at contact@yourcompany.com or call (123) 456-7890. Want to speak with a human?' },
  { keywords: ['seo', 'search engine'], response: 'Our SEO includes keyword research, on-page optimization, and link building. Want a free SEO audit?' },
  { keywords: ['ppc', 'ads', 'advertising'], response: 'Our PPC campaigns maximize ROI on platforms like Google Ads. Want to discuss ad goals?' },
  { keywords: ['social media', 'smm'], response: 'We manage social media on platforms like Facebook, Twitter, and Instagram to boost engagement. Need a social media plan?' },
  { keywords: ['content marketing', 'content'], response: 'Our content marketing includes blogs, videos, and infographics to engage your audience. Want content ideas?' },
  { keywords: ['email', 'email marketing'], response: 'We create targeted email campaigns to nurture leads and drive sales. Interested in email strategies?' },
  { keywords: ['website', 'web design'], response: 'We design responsive, SEO-friendly websites to boost your online presence. Need a website makeover?' },
  { keywords: ['analytics', 'tracking', 'data'], response: 'We use Google Analytics to track campaign performance. Want insights into your data?' },
  { keywords: ['strategy', 'plan', 'marketing plan'], response: 'We craft custom digital marketing strategies to meet your goals. Ready to discuss your plan?' },
  { keywords: ['leads', 'lead generation'], response: 'Our lead generation uses SEO, PPC, and content to attract customers. Want to boost leads?' },
  { keywords: ['default'], response: 'I’m not sure about that. Could you clarify or ask about our iOS/web services?' }
];

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

app.get('/', (req, res) => {
  res.redirect('/chat.html');
});

app.post('/admin/login', (req, res) => {
  try {
    const { username, password } = req.body;
    console.log('Login attempt:', { username });
    if (username === 'admin' && password === process.env.ADMIN_PASSWORD) {
      res.json({ status: 'success', token: adminToken });
    } else {
      res.status(401).json({ status: 'error', message: 'Invalid credentials' });
    }
  } catch (error) {
    console.error('Error in /admin/login:', error.message);
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
});

app.post('/admin/verify-token', (req, res) => {
  try {
    const { token } = req.body;
    if (token === adminToken) {
      res.json({ status: 'success' });
    } else {
      res.status(401).json({ status: 'error', message: 'Invalid token' });
    }
  } catch (error) {
    console.error('Error in /admin/verify-token:', error.message);
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
});

app.get('/chat_history/:userId', async (req, res) => {
  try {
    const userId = req.params.userId;
    console.log('Fetching history for user:', userId);
    let history = chatHistory.get(userId) || [];
    if (history.length === 0) {
      try {
        const data = await fs.readFile(HISTORY_FILE, 'utf8');
        if (data.trim()) {
          const savedHistory = JSON.parse(data);
          history = savedHistory[userId] || [];
        }
      } catch (error) {
        console.error('Error reading chat history file:', error.message);
      }
    }
    res.json(history);
  } catch (error) {
    console.error('Error in /chat_history:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/all_chat_users', async (req, res) => {
  try {
    let users = Array.from(chatHistory.keys());
    if (users.length === 0) {
      try {
        const data = await fs.readFile(HISTORY_FILE, 'utf8');
        if (data.trim()) {
          const savedHistory = JSON.parse(data);
          users = Object.keys(savedHistory);
        }
      } catch (error) {
        console.error('Error reading chat history file:', error.message);
      }
    }
    console.log('Fetching all chat users:', users);
    res.json(users);
  } catch (error) {
    console.error('Error in /all_chat_users:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/send-transcript', async (req, res) => {
  try {
    const { userId, chatHistory: transcript } = req.body;
    console.log('Received transcript for user:', userId, 'Transcript length:', transcript.length);
    chatHistory.set(userId, transcript);
    await saveChatHistoryToFile(userId, transcript);
    res.json({ status: 'success' });
  } catch (error) {
    console.error('Error in /send-transcript:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/faqs', async (req, res) => {
  try {
    const faqs = await loadFAQs();
    res.json(faqs);
  } catch (error) {
    console.error('Error in /faqs:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/faq-sources', async (req, res) => {
  try {
    const sources = await loadSources();
    res.json(sources);
  } catch (error) {
    console.error('Error in /faq-sources:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/add-faq', async (req, res) => {
  try {
    const { id, question, answer } = req.body;
    if (!question || !answer) {
      return res.status(400).json({ status: 'error', message: 'Question and answer are required' });
    }
    let faqs = await loadFAQs();
    if (id) {
      const index = faqs.findIndex(faq => faq.id === id);
      if (index !== -1) {
        faqs[index] = { id, question, answer };
      } else {
        return res.status(404).json({ status: 'error', message: 'FAQ not found' });
      }
    } else {
      faqs.push({ id: uuidv4(), question, answer });
    }
    await saveFAQs(faqs);
    res.json({ status: 'success', message: id ? 'FAQ updated' : 'FAQ added' });
  } catch (error) {
    console.error('Error in /add-faq:', error.message);
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
});

app.post('/delete-faq', async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) {
      return res.status(400).json({ status: 'error', message: 'FAQ ID is required' });
    }
    let faqs = await loadFAQs();
    const index = faqs.findIndex(faq => faq.id === id);
    if (index === -1) {
      return res.status(404).json({ status: 'error', message: 'FAQ not found' });
    }
    faqs.splice(index, 1);
    await saveFAQs(faqs);
    res.json({ status: 'success', message: 'FAQ deleted' });
  } catch (error) {
    console.error('Error in /delete-faq:', error.message);
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
});

app.post('/delete-faq-source', async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) {
      return res.status(400).json({ status: 'error', message: 'Source ID is required' });
    }
    let sources = await loadSources();
    const index = sources.findIndex(source => source.id === id);
    if (index === -1) {
      return res.status(404).json({ status: 'error', message: 'Source not found' });
    }
    sources.splice(index, 1);
    await saveSources(sources);
    res.json({ status: 'success', message: 'Source deleted' });
  } catch (error) {
    console.error('Error in /delete-faq-source:', error.message);
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
});

app.get('/welcome-message', async (req, res) => {
  try {
    const message = await loadWelcomeMessage();
    res.json(message);
  } catch (error) {
    console.error('Error in /welcome-message:', error.message);
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
});

app.post('/update-welcome-message', async (req, res) => {
  try {
    const { message } = req.body;
    if (!message) {
      return res.status(400).json({ status: 'error', message: 'Welcome message is required' });
    }
    await saveWelcomeMessage(message);
    res.json({ status: 'success', message: 'Welcome message updated' });
  } catch (error) {
    console.error('Error in /update-welcome-message:', error.message);
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
});

app.get('/admin-email', async (req, res) => {
  try {
    const config = await loadConfig();
    res.json({ email: config.adminEmail || process.env.ADMIN_EMAIL });
  } catch (error) {
    console.error('Error in /admin-email:', error.message);
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
});

app.post('/update-admin-email', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ status: 'error', message: 'Email is required' });
    }
    const config = await loadConfig();
    config.adminEmail = email;
    await saveConfig(config);
    res.json({ status: 'success', message: 'Admin email updated' });
  } catch (error) {
    console.error('Error in /update-admin-email:', error.message);
    res.status(500).json({ status: 'error', message: 'Server error' });
  }
});

app.post('/upload-faq-source', upload.single('pdf'), async (req, res) => {
  try {
    const pdfFile = req.file;
    const url = req.body.url;
    if (!pdfFile && !url) {
      return res.status(400).json({ status: 'error', message: 'No PDF or URL provided' });
    }
    
    let faqs = [];
    let sources = await loadSources();
    
    if (pdfFile) {
      const pdfResult = await generateFAQsFromPDF(pdfFile.path, pdfFile.originalname);
      faqs.push(...pdfResult.faqs);
      sources.push({
        id: uuidv4(),
        type: 'pdf',
        name: pdfFile.originalname,
        text: pdfResult.text,
        added: new Date().toISOString()
      });
      await fs.unlink(pdfFile.path);
    }
    
    if (url) {
      const urlResult = await generateFAQsFromURL(url);
      faqs.push(...urlResult.faqs);
      sources.push({
        id: uuidv4(),
        type: 'url',
        url,
        text: urlResult.text,
        added: new Date().toISOString()
      });
    }
    
    const uniqueFaqs = [];
    const seenQuestions = new Set();
    for (const faq of faqs) {
      if (!seenQuestions.has(faq.question)) {
        uniqueFaqs.push(faq);
        seenQuestions.add(faq.question);
      }
    }
    
    let existingFaqs = await loadFAQs();
    existingFaqs.push(...uniqueFaqs.slice(0, 10));
    await saveFAQs(existingFaqs);
    await saveSources(sources);
    
    res.json({ status: 'success', message: 'FAQs generated and knowledge base updated' });
  } catch (error) {
    console.error('Error in /upload-faq-source:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to process FAQ source' });
  }
});

loadChatHistoryFromFile();
loadFAQs();
loadKnowledgeBase();
loadWelcomeMessage();
loadConfig();
loadSources();

let chatbotPosition = { position: 'bottom-right', x: '20px', y: '90px' };
let togglePosition = { position: 'bottom-right', x: '20px', y: '20px' };

io.on('connection', (socket) => {
  let userId = null;
  console.log('New connection:', socket.id);

  socket.on('register_user', (data) => {
    try {
      userId = data.userId || `user_${socket.id}_${Date.now()}`;
      if (activeUsers.has(userId)) {
        console.log('User already registered:', userId);
        socket.emit('user_registered', { userId });
        return;
      }
      activeUsers.add(userId);
      socket.join(userId);
      console.log('User registered:', userId, 'Active users:', Array.from(activeUsers));
      io.emit('active_users', Array.from(activeUsers));
      socket.emit('user_registered', { userId });
      io.to('admin_room').emit('new_chat', { userId });
      socket.emit('chatbot_position', chatbotPosition);
      socket.emit('toggle_position', togglePosition);
      sendEmailNotification('new_user', { userId });
      console.log('New chat started:', userId);
    } catch (error) {
      console.error('Error in register_user:', error.message);
    }
  });

  socket.on('register_admin', () => {
    try {
      socket.join('admin_room');
      console.log('Admin registered:', socket.id);
      socket.emit('active_users', Array.from(activeUsers));
      socket.emit('chatbot_position', chatbotPosition);
      socket.emit('toggle_position', togglePosition);
      socket.emit('refresh_admin_ui');
    } catch (error) {
      console.error('Error in register_admin:', error.message);
    }
  });

  socket.on('request_active_users', () => {
    try {
      socket.emit('active_users', Array.from(activeUsers));
      console.log('Active users requested:', Array.from(activeUsers));
    } catch (error) {
      console.error('Error in request_active_users:', error.message);
    }
  });

  socket.on('user_active', (data) => {
    try {
      const { userId } = data;
      if (activeUsers.has(userId)) {
        console.log(`User ${userId} confirmed active`);
        io.to('admin_room').emit('user_status', { userId, status: 'active' });
      }
    } catch (error) {
      console.error('Error in user_active:', error.message);
    }
  });

  socket.on('request_welcome_message', async (data) => {
    try {
      const { userId } = data;
      if (!userId) {
        console.error('Invalid request_welcome_message data:', data);
        return;
      }
      const welcome = await loadWelcomeMessage();
      const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
      const msgData = { userId, message: welcome.message, sender: 'bot', timestamp };
      if (!chatHistory.has(userId)) chatHistory.set(userId, []);
      chatHistory.get(userId).push(msgData);
      io.to(userId).emit('welcome_message', msgData);
      console.log('Sent welcome message to user:', userId);
    } catch (error) {
      console.error('Error in request_welcome_message:', error.message);
    }
  });

  socket.on('user_message', async (data) => {
    try {
      const { userId, message, isDetailed } = data;
      if (!userId || !message) {
        console.error('Invalid user_message data:', data);
        return;
      }
      const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
      const msgData = { userId, message, sender: 'user', timestamp };
      if (!chatHistory.has(userId)) chatHistory.set(userId, []);
      chatHistory.get(userId).push(msgData);
      io.to(userId).emit('message', msgData);
      io.to('admin_room').emit('live_messages', msgData);
      console.log('User message:', msgData);

      if (adminAssignments.has(userId) || humanRequestedUsers.has(userId)) {
        console.log(`Skipping bot/AI response for user ${userId} due to admin takeover or human request`);
        if (adminAssignments.has(userId)) {
          adminAssignments.get(userId).lastResponseTime = Date.now();
        }
      } else {
        const reply = botReplies.find(r => 
          r.keywords.some(k => message.toLowerCase().includes(k)) || r.keywords.includes('default')
        );
        let response = reply.response;
        let sender = 'bot';

        if (reply.keywords.includes('default')) {
          const aiResponse = await getAIResponse(message, userId, isDetailed);
          if (aiResponse) {
            response = aiResponse;
            sender = 'ai';
          }
        }

        setTimeout(() => {
          const botMsg = { 
            userId, 
            message: response, 
            sender, 
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true }) 
          };
          chatHistory.get(userId).push(botMsg);
          io.to(userId).emit('message', botMsg);
          io.to('admin_room').emit('live_messages', botMsg);
          console.log(`${sender} reply:`, botMsg);
        }, 1000);
      }
    } catch (error) {
      console.error('Error in user_message:', error.message);
    }
  });

  socket.on('admin_message', (data) => {
    try {
      const { userId, message } = data;
      if (!userId || !message) {
        console.error('Invalid admin_message data:', data);
        return;
      }
      const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
      const msgData = { userId, message, sender: 'admin', timestamp };
      if (!chatHistory.has(userId)) chatHistory.set(userId, []);
      chatHistory.get(userId).push(msgData);
      io.to(userId).emit('message', msgData);
      io.to('admin_room').emit('live_messages', msgData);
      console.log('Admin message:', msgData);

      if (adminAssignments.has(userId)) {
        adminAssignments.get(userId).lastResponseTime = Date.now();
      }
    } catch (error) {
      console.error('Error in admin_message:', error.message);
    }
  });

  socket.on('admin_takeover', (data) => {
    try {
      const { userId } = data;
      if (!userId) {
        console.error('Invalid admin_takeover data:', data);
        return;
      }
      adminAssignments.set(userId, { socketId: socket.id, lastResponseTime: Date.now() });
      humanRequestedUsers.delete(userId); // Reset: Allow AI responses after admin takes over
      const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
      const msgData = {
        userId,
        message: 'An admin has taken over the chat.',
        sender: 'admin',
        timestamp
      };
      if (!chatHistory.has(userId)) chatHistory.set(userId, []);
      chatHistory.get(userId).push(msgData);
      io.to(userId).emit('takeover_notice', msgData);
      io.to('admin_room').emit('chat_transferred', { userId, adminSocketId: socket.id });
      console.log('Admin takeover:', msgData);
    } catch (error) {
      console.error('Error in admin_takeover:', error.message);
    }
  });

  socket.on('request_human', (data) => {
    try {
      const { userId } = data;
      if (!userId) {
        console.error('Invalid request_human data:', data);
        return;
      }
      humanRequestedUsers.add(userId); // Set: Disable AI responses
      io.to('admin_room').emit('human_request', { userId });
      sendEmailNotification('human_request', { userId });
      console.log('Human request by:', userId);
    } catch (error) {
      console.error('Error in request_human:', error.message);
    }
  });

  socket.on('end_chat', (data) => {
    try {
      const { userId } = data;
      if (!userId) {
        console.error('Invalid end_chat data:', data);
        return;
      }
      const messages = chatHistory.get(userId) || [];
      const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
      io.to(userId).emit('chat_ended', { userId, timestamp });
      io.to('admin_room').emit('chat_ended', { userId, timestamp });
      activeUsers.delete(userId);
      adminAssignments.delete(userId);
      humanRequestedUsers.delete(userId); // Reset: Clear human request state
      io.emit('active_users', Array.from(activeUsers));
      saveChatHistoryToFile(userId, messages);
      chatHistory.set(userId, []);
      sendEmailNotification('chat_ended', { userId, messages });
      console.log('Chat ended and history cleared for:', userId);
    } catch (error) {
      console.error('Error in end_chat:', error.message);
    }
  });

  socket.on('update_chatbot_position', (data) => {
    try {
      chatbotPosition = data;
      io.emit('chatbot_position', chatbotPosition);
      console.log('Chatbot position updated:', chatbotPosition);
    } catch (error) {
      console.error('Error in update_chatbot_position:', error.message);
    }
  });

  socket.on('update_toggle_position', (data) => {
    try {
      togglePosition = data;
      io.emit('toggle_position', togglePosition);
      console.log('Toggle position updated:', togglePosition);
    } catch (error) {
      console.error('Error in update_toggle_position:', error.message);
    }
  });

  socket.on('welcome_message_updated', () => {
    console.log('Broadcasting welcome message update');
    io.emit('welcome_message_updated');
  });

  socket.on('disconnect', () => {
    try {
      if (userId && activeUsers.has(userId)) {
        activeUsers.delete(userId);
        io.emit('active_users', Array.from(activeUsers));
        io.to('admin_room').emit('user_status', { userId, status: 'disconnected' });
        console.log('User disconnected:', userId, 'Active users:', Array.from(activeUsers));
      }
      console.log('Socket disconnected:', socket.id);
    } catch (error) {
      console.error('Error in disconnect:', error.message);
    }
  });
});

const port = process.env.PORT || 3000;
server.listen(port, () => {
  console.log(`Server running on http://localhost:${port}`);
});