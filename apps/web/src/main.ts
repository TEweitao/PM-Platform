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

createApp(App).use(createPinia()).use(router).mount('#app');
