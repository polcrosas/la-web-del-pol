import React from 'react';
import { BrowserRouter as Router, Routes, Route } from 'react-router-dom';
import Home from './pages/Home';
import MTG from './pages/MTG';
import Dolphin from './pages/Dolphin';

function App() {
  return (
    <Router>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/mtg" element={<MTG />} />
        <Route path="/dolphin" element={<Dolphin />} />
      </Routes>
    </Router>
  );
}

export default App;
