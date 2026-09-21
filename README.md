# 🌐 SmartBuddy IoT Platform

![SmartBuddy Banner](smartbuddy.png)

SmartBuddy is a full-stack, enterprise-grade IoT platform built to manage, monitor, and interact with hardware machines in real-time. This system provides a comprehensive admin dashboard, real-time diagnostic tools, and seamless financial integrations (Razorpay).

## 🚀 Tech Stack

### Frontend (Client-Side)
- **Framework:** React 18 + Vite
- **Routing:** React Router v6
- **Data Visualization:** Recharts
- **Internationalization:** i18next (Multi-language support)
- **Exports:** jsPDF & jsPDF-Autotable
- **Styling:** Custom CSS with Lucide React Icons

### Backend (Server-Side)
- **Framework:** Node.js + Express.js
- **Database:** MySQL 8 (mysql2)
- **IoT Communication:** MQTT Protocol (`mqtt` library)
- **Payments:** Razorpay API Integration
- **Storage:** AWS S3 Direct Uploads (`multer-s3`, `@aws-sdk/client-s3`)
- **Security:** Helmet, Express Rate Limiter, bcryptjs, JSON Web Tokens (JWT)

## 💡 Key Features

- **Real-Time MQTT Diagnostics:** Live monitoring and payload sending for hardware PCBs and machines.
- **Machine Management:** Add, configure, and monitor vending/IoT machines.
- **Secure Financials:** Built-in Razorpay integration with strictly enforced UPI/Coin-mode payment handling.
- **Role-Based Access Control (RBAC):** Admin, Technician, and User roles secured via JWT.
- **AWS S3 File Storage:** Seamless handling of firmware files and images uploaded directly to S3.
- **Multilingual Support:** Dynamic language switching for regional deployments.

## 🛠️ Project Structure

```text
├── frontend/             # React Vite Application
│   ├── src/              # Components, Contexts, Hooks, Utils
│   └── package.json      
├── server/               # Node.js + Express Backend
│   ├── src/              # Controllers, Routes, Config, Middlewares
│   └── package.json      
├── docs/                 # Documentation & Architecture diagrams
└── smart_fixed.sql       # Database schema and auto-migration scripts
```

## ⚙️ Installation & Setup

1. **Clone the repository**
   ```bash
   git clone https://github.com/Smartbuddy1/IOT.git
   cd IOT
   ```

2. **Database Setup**
   Import the provided database schema to your local MySQL instance:
   ```bash
   mysql -u root -p < smart_fixed.sql
   ```

3. **Backend Setup**
   ```bash
   cd server
   npm install
   # Create a .env file with your MYSQL, Razorpay, MQTT, and AWS S3 credentials
   npm run dev
   ```

4. **Frontend Setup**
   ```bash
   cd ../frontend
   npm install
   npm run dev
   ```

## 🚀 Deployment
- **Frontend:** Automatically deployed on **Vercel** (`smartbuddyiot.vercel.app`).
- **Backend:** Hosted on an **AWS EC2** instance via PM2 with Nginx reverse proxy.

## 📝 License
Proprietary Software - Developed by Akshay Shelke.
