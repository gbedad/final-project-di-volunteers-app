// Page "À traiter" of the team
import { todoList } from '../services/todo.js';
import { MANAGER_ROLES } from '../middlewares/authAdmin.js';

export const getTodo = async (req, res) => {
  try {
    res.json(await todoList({ manager: MANAGER_ROLES.includes(req.user?.role) }));
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: 'La liste « À traiter » n’a pas pu être chargée' });
  }
};
