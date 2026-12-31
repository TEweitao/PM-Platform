/**
 * @module web/main
 * @description 前端 SPA 启动入口。
 */
import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import { router } from './router';
import './styles/tokens.css';
import './styles/app.css';

// 在挂载前提前应用持久化主题，避免首屏闪烁
const savedTheme = localStorage.getItem('pmp_theme') === 'dark' ? 'dark' : 'light';
document.documentElement.setAttribute('data-theme', savedTheme);
const metaTheme = document.querySelector('meta[name="theme-color"]');
if (metaTheme) metaTheme.setAttribute('content', savedTheme === 'dark' ? '#17181c' : '#165DFF');

createApp(App).use(createPinia()).use(router).mount('#app');
