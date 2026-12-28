import { useQuery } from '@tanstack/react-query';
import { api, type Me } from './api';

export const useMe = () => useQuery({ queryKey: ['me'], queryFn: () => api<Me>('/auth/me') });
